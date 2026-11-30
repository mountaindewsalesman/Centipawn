// Runs the screenshot reader (board-reader.js) off the main thread. The model (~130 KB) is fetched on first use.
import { readBoard, loadModel } from './board-reader.js';

let model = null;
self.onmessage = async (e) => {
  const { id, img } = e.data;
  try {
    if (!model) {
      const r = await fetch(new URL('../assets/board-reader.bin', import.meta.url));
      if (!r.ok) throw new Error('Could not load the board reader model');
      model = loadModel(await r.arrayBuffer());
    }
    self.postMessage({ id, res: readBoard(img, model) });
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};
