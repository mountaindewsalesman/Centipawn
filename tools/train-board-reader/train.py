"""Train the square classifier and export it for js/screenshot.js.
   python3 train.py <train.npz> <val.npz> <out.bin> [epochs]

Network (input: one 32×32 grayscale square, 0..255, normalized to (x - 128) / 64):
  conv3×3 1→16, ReLU, maxpool 2   (BatchNorm during training, folded into the conv on export)
  conv3×3 16→32, ReLU, maxpool 2
  conv3×3 32→64, ReLU, maxpool 2
  dense 1024→96, ReLU
  dense 96→13 (empty, PNBRQK, pnbrqk)

Export format (little endian), layer by layer in the order above:
  float32 scale[out], float32 bias[out], int8 weight[out × in × kh × kw]  (padded to 4 bytes)
  weight ≈ int8 × scale (symmetric per-output-channel quantization).
"""
import struct
import sys

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

torch.set_num_threads(4)
CLASSES = ['.', 'P', 'N', 'B', 'R', 'Q', 'K', 'p', 'n', 'b', 'r', 'q', 'k']


class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.c1, self.b1 = nn.Conv2d(1, 16, 3, padding=1), nn.BatchNorm2d(16)
        self.c2, self.b2 = nn.Conv2d(16, 32, 3, padding=1), nn.BatchNorm2d(32)
        self.c3, self.b3 = nn.Conv2d(32, 64, 3, padding=1), nn.BatchNorm2d(64)
        self.f1 = nn.Linear(1024, 96)
        self.f2 = nn.Linear(96, 13)
        self.drop = nn.Dropout(0.2)

    def forward(self, x):
        x = (x - 128.0) / 64.0
        x = F.max_pool2d(F.relu(self.b1(self.c1(x))), 2)
        x = F.max_pool2d(F.relu(self.b2(self.c2(x))), 2)
        x = F.max_pool2d(F.relu(self.b3(self.c3(x))), 2)
        x = self.drop(F.relu(self.f1(x.flatten(1))))
        return self.f2(x)


def augment(x):
    """x: (B,1,32,32) float 0..255 — brightness/contrast/gamma, noise, ±1 px shifts"""
    B = x.shape[0]
    c = torch.empty(B, 1, 1, 1).uniform_(0.75, 1.25)
    m = x.mean(dim=(2, 3), keepdim=True)
    x = (x - m) * c + m + torch.empty(B, 1, 1, 1).uniform_(-25, 25)
    g = torch.empty(B, 1, 1, 1).uniform_(0.8, 1.25)
    x = 255 * (x.clamp(0, 255) / 255) ** g
    x = x + torch.randn_like(x) * torch.empty(B, 1, 1, 1).uniform_(0, 6)
    sh = np.random.randint(-1, 2, size=2)
    if np.random.rand() < 0.5:
        x = torch.roll(x, shifts=(int(sh[0]), int(sh[1])), dims=(2, 3))
    return x.clamp(0, 255)


def evaluate(net, X, Y):
    net.eval()
    correct, n = 0, 0
    conf = np.zeros((13, 13), np.int64)
    with torch.no_grad():
        for i in range(0, len(X), 4096):
            xb = torch.from_numpy(X[i:i + 4096]).float().unsqueeze(1)
            p = net(xb).argmax(1).numpy()
            y = Y[i:i + 4096]
            correct += (p == y).sum()
            n += len(y)
            np.add.at(conf, (y, p), 1)
    return correct / n, conf


def fold(conv, bn):
    w = conv.weight.detach().numpy().astype(np.float64)
    b = conv.bias.detach().numpy().astype(np.float64)
    g = bn.weight.detach().numpy() / np.sqrt(bn.running_var.detach().numpy() + bn.eps)
    w = w * g[:, None, None, None]
    b = (b - bn.running_mean.detach().numpy()) * g + bn.bias.detach().numpy()
    return w, b


def export(net, path):
    layers = [fold(net.c1, net.b1), fold(net.c2, net.b2), fold(net.c3, net.b3),
              (net.f1.weight.detach().numpy(), net.f1.bias.detach().numpy()),
              (net.f2.weight.detach().numpy(), net.f2.bias.detach().numpy())]
    out = bytearray()
    for w, b in layers:
        flat = w.reshape(w.shape[0], -1)
        scale = np.abs(flat).max(1) / 127.0
        scale[scale == 0] = 1e-8
        q = np.clip(np.round(flat / scale[:, None]), -127, 127).astype(np.int8)
        out += np.asarray(scale, '<f4').tobytes() + np.asarray(b, '<f4').tobytes() + q.tobytes()
        while len(out) % 4:
            out += b'\0'
    with open(path, 'wb') as f:
        f.write(out)
    return layers


def quantized_forward(layers, X):
    """numpy reference of the int8 model (what the JS computes), to check the export"""
    def q(w):
        flat = w.reshape(w.shape[0], -1)
        s = np.abs(flat).max(1) / 127.0
        s[s == 0] = 1e-8
        return (np.clip(np.round(flat / s[:, None]), -127, 127) * s[:, None]).reshape(w.shape)
    x = (torch.from_numpy(X).float().unsqueeze(1) - 128.0) / 64.0  # the JS normalizes the same way
    for i, (w, b) in enumerate(layers[:3]):
        x = F.max_pool2d(F.relu(F.conv2d(x, torch.from_numpy(q(w)).float(), torch.from_numpy(np.asarray(b)).float(), padding=1)), 2)
    x = x.flatten(1)
    w, b = layers[3]
    x = F.relu(x @ torch.from_numpy(q(w)).float().T + torch.from_numpy(b).float())
    w, b = layers[4]
    return (x @ torch.from_numpy(q(w)).float().T + torch.from_numpy(b).float()).numpy()


def main():
    tr, va, out = sys.argv[1], sys.argv[2], sys.argv[3]
    epochs = int(sys.argv[4]) if len(sys.argv) > 4 else 7
    d = np.load(tr)
    X, Y = d['X'], d['Y'].astype(np.int64)
    v = np.load(va)
    VX, VY = v['X'], v['Y'].astype(np.int64)
    print('train', X.shape, 'val', VX.shape)
    torch.manual_seed(0)
    net = Net()
    opt = torch.optim.AdamW(net.parameters(), 2e-3, weight_decay=1e-4)
    steps = epochs * (len(X) // 256)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, 3e-3, total_steps=steps)
    Xt = torch.from_numpy(X)
    Yt = torch.from_numpy(Y)
    for ep in range(epochs):
        net.train()
        perm = torch.randperm(len(X))
        tot, nb = 0.0, 0
        for i in range(0, len(X) - 255, 256):
            idx = perm[i:i + 256]
            xb = augment(Xt[idx].float().unsqueeze(1))
            loss = F.cross_entropy(net(xb), Yt[idx], label_smoothing=0.02)
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            tot += loss.item()
            nb += 1
        acc, conf = evaluate(net, VX, VY)
        print(f'epoch {ep + 1}: loss {tot / nb:.4f}  held-out square accuracy {acc * 100:.2f}%', flush=True)
        export(net, out)  # a usable model after every epoch
    acc, conf = evaluate(net, VX, VY)
    print('confusion (rows = truth):', CLASSES)
    for i in range(13):
        print(CLASSES[i], ' '.join(f'{c:6d}' for c in conf[i]))
    torch.save(net.state_dict(), out + '.pt')
    layers = export(net, out)
    qp = quantized_forward(layers, VX).argmax(1)
    print(f'int8 export: held-out square accuracy {(qp == VY).mean() * 100:.2f}%  -> {out}')


if __name__ == '__main__':
    main()
