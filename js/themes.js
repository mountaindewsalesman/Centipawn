// Mistake themes: why a bad move was bad. Tags are assigned in coach.explainMove (rec.tags).
// kind 'allowed' = something you let the opponent do (practice in "Fix my mistakes"),
// kind 'missed'  = something you could have done (practice in "Punish their mistakes").
export const THEMES = {
  'hung-piece': { label: 'Left a piece hanging', short: 'Hanging pieces', kind: 'allowed', tip: 'Before every move, check: what does my move leave undefended, and what can the opponent capture next?' },
  'ignored-threat': { label: 'Ignored a threat', short: 'Ignored threats', kind: 'allowed', tip: 'Ask "what does my opponent\'s last move threaten?" before planning your own move.' },
  'allowed-mate': { label: 'Walked into mate', short: 'Allowed mate', kind: 'allowed', tip: 'Check your king\'s safety each move — especially checks and back-rank weaknesses.' },
  'allowed-fork': { label: 'Allowed a fork', short: 'Allowed forks', kind: 'allowed', tip: 'Watch for squares where an enemy knight or queen could attack two of your pieces at once.' },
  'allowed-pin': { label: 'Allowed a pin', short: 'Allowed pins', kind: 'allowed', tip: 'Avoid lining up your king or queen with other pieces on files and diagonals the opponent controls.' },
  'allowed-skewer': { label: 'Allowed a skewer', short: 'Allowed skewers', kind: 'allowed', tip: 'Valuable pieces on the same line as your king or queen are skewer targets.' },
  'allowed-discovered': { label: 'Allowed a discovered attack', short: 'Discovered attacks', kind: 'allowed', tip: 'When an enemy piece moves out of the way, what does the piece behind it hit?' },
  'missed-mate': { label: 'Missed a mate', short: 'Missed mates', kind: 'missed', tip: 'Look at every check first — forcing moves can lead to mate.' },
  'missed-fork': { label: 'Missed a fork', short: 'Missed forks', kind: 'missed', tip: 'Scan for squares where one of your pieces would attack two targets.' },
  'missed-pin': { label: 'Missed a pin or skewer', short: 'Missed pins', kind: 'missed', tip: 'Look for enemy pieces lined up with their king or queen.' },
  'missed-discovered': { label: 'Missed a discovered attack', short: 'Missed discoveries', kind: 'missed', tip: 'Moving a piece can unleash the piece behind it — look for those.' },
  'missed-material': { label: 'Missed winning material', short: 'Missed material', kind: 'missed', tip: 'After your opponent moves, check: is anything of theirs undefended or attacked more than defended?' },
  'positional': { label: 'Slow or positional error', short: 'Positional', kind: 'allowed', tip: 'Not a one-move tactic: compare plans, piece activity and pawn structure with the engine line.' },
  'time-trouble': { label: 'Made in time trouble', short: 'Time trouble', kind: 'context', tip: 'Spend time earlier on critical moves so you have time left at the end.' },
};

export const themeLabel = (t) => (THEMES[t] ? THEMES[t].label : t);
