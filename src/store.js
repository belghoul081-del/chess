// تخزين دائم بسيط (ملف JSON): اللاعبون + نتائج كل زوج لاعبين
// على Render: الملف يُمسح عند كل نشر/إعادة تشغيل في الخطة المجانية.
// لحفظ دائم: أضف Disk على Render واضبط DATA_FILE=/data/data.json
const fs = require('fs');
const path = require('path');

const FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data.json');
let data = { players: {}, h2h: {} };
try {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (_) {}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFile(FILE, JSON.stringify(data), () => {}), 300);
}

const key = (a, b) => [a, b].sort().join('|');

module.exports = {
  upsertPlayer(id, name) {
    data.players[id] = { name };
    save();
  },
  getPlayer: (id) => data.players[id],
  allPlayers: () => Object.entries(data.players).map(([id, p]) => ({ id, name: p.name })),

  addWin(winnerId, loserId) {
    const r = (data.h2h[key(winnerId, loserId)] ??= {});
    r[winnerId] = (r[winnerId] || 0) + 1;
    save();
  },
  /** من وجهة نظر me: wins = فوزي عليه، losses = فوزه عليّ */
  record(me, other) {
    const r = data.h2h[key(me, other)] || {};
    return { wins: r[me] || 0, losses: r[other] || 0 };
  },
};
