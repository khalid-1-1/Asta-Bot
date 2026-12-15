const shuffle = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export const gameIdFor = (base, owners) => (owners && owners.length ? `${base}:${owners[0]}` : base);

const GAMES_SECTION = "c:العاب";

export const launchers = {
  حجر: () => [
    { label: "🪨 حجر", action: { t: "cmd", command: "حجر", args: "حجر" } },
    { label: "📄 ورقة", action: { t: "cmd", command: "حجر", args: "ورقة" } },
    { label: "✂️ مقص", action: { t: "cmd", command: "حجر", args: "مقص" } },
  ],
  تخمين: () => [{ label: "🎯 ابدأ اللعبة", action: { t: "cmd", command: "تخمين" } }],
  رياضيات: () => [{ label: "🧮 ابدأ اللعبة", action: { t: "cmd", command: "رياضيات" } }],
  مارد: () => [{ label: "🔮 ابدأ اللعبة", action: { t: "cmd", command: "مارد", args: "ابدا" } }],
};

export function rpsKeyboard({ owners }) {
  return {
    gameId: gameIdFor("rps", owners),
    owners,
    title: "🪨📄✂️ حجر ورقة مقص",
    body: "اختار تاني لو عايز تلعب جولة جديدة.",
    options: [
      { label: "🪨 حجر", command: "حجر", args: "حجر" },
      { label: "📄 ورقة", command: "حجر", args: "ورقة" },
      { label: "✂️ مقص", command: "حجر", args: "مقص" },
    ],
    controls: [{ label: "🎮 الألعاب", menu: GAMES_SECTION }],
  };
}

export function guessCandidates(lo, hi, count = 6) {
  const low = Math.max(1, lo);
  const high = Math.min(100, hi);
  if (high < low) return [];
  const span = high - low + 1;
  if (span <= count) return Array.from({ length: span }, (_, i) => low + i);
  const out = new Set();
  for (let i = 0; i < count; i++) out.add(low + Math.round(((span - 1) * (i + 0.5)) / count));
  return [...out].sort((a, b) => a - b);
}

export function guessKeyboard({ owners, lo, hi, hint }) {
  return {
    gameId: "guess",
    owners,
    title: "🎯 تخمين الرقم",
    body: `${hint ? `${hint}\n\n` : ""}الرقم بين ${Math.max(1, lo)} و ${Math.min(100, hi)}\nاختار تخمين أو اكتب رقم مباشرة.`,
    listTitle: "اختر رقم",
    options: guessCandidates(lo, hi).map((n) => ({ label: `🔢 ${n}`, text: String(n) })),
    controls: [
      { label: "🛑 إيقاف", text: "توقف" },
      { label: "🎮 الألعاب", menu: GAMES_SECTION },
    ],
  };
}

export function mathLevelKeyboard({ owners }) {
  return {
    gameId: "math",
    owners,
    title: "🧮 لعبة الرياضيات",
    body: "اختار مستوى الصعوبة.",
    listTitle: "المستوى",
    options: [
      { label: "1️⃣ خرافي", text: "1" },
      { label: "2️⃣ صعب", text: "2" },
      { label: "3️⃣ متوسط", text: "3" },
      { label: "4️⃣ سهل", text: "4" },
    ],
    controls: [
      { label: "🛑 إيقاف", text: "توقف" },
      { label: "🎮 الألعاب", menu: GAMES_SECTION },
    ],
  };
}

export function mathChoices(answer) {
  const correct = Number(answer);
  if (!Number.isFinite(correct)) return [];
  const set = new Set([correct]);
  let guard = 0;
  while (set.size < 4 && guard++ < 200) {
    const delta = 1 + Math.floor(Math.random() * 12);
    const candidate = correct + (Math.random() < 0.5 ? -delta : delta);
    if (candidate >= 0) set.add(candidate);
  }
  return shuffle([...set]).map(String);
}

export function mathQuestionKeyboard({ owners, question, choices, attempt }) {
  return {
    gameId: "math",
    owners,
    title: "🧮 المسألة",
    body: `🤖 *${question} = ؟*${attempt ? `\n\n❌ محاولات خاطئة: ${attempt}` : ""}`,
    listTitle: "اختر الإجابة",
    options: choices.map((c) => ({ label: `✅ ${c}`, text: c })),
    controls: [
      { label: "🛑 إيقاف", text: "توقف" },
      { label: "🎮 الألعاب", menu: GAMES_SECTION },
    ],
  };
}

export function mathEndKeyboard({ owners }) {
  return {
    gameId: "math",
    owners,
    title: "🧮 الرياضيات",
    body: "انتهت الجولة.",
    controls: [
      { label: "🔁 العب تاني", command: "رياضيات" },
      { label: "🎮 الألعاب", menu: GAMES_SECTION },
    ],
  };
}

export function akinatorQuestionKeyboard({ owners, step, question }) {
  return {
    gameId: gameIdFor("akinator", owners),
    owners,
    title: `❓ سؤال رقم ${step + 1}`,
    body: question,
    listTitle: "إجابتك",
    options: [
      { label: "✅ نعم", command: "مارد", args: "نعم" },
      { label: "❌ لا", command: "مارد", args: "لا" },
      { label: "🤔 لا أعرف", command: "مارد", args: "لا اعرف" },
      { label: "🤷 ربما", command: "مارد", args: "ربما" },
      { label: "🤨 ربما لا", command: "مارد", args: "ربما لا" },
    ],
    controls: [
      { label: "↩ رجوع", command: "مارد", args: "رجوع" },
      { label: "🗑 إنهاء", command: "مارد", args: "حذف" },
    ],
  };
}

export function akinatorGuessKeyboard({ owners, name }) {
  return {
    gameId: gameIdFor("akinator", owners),
    owners,
    title: "🎯 تخميني",
    body: `🕴🏻 *${name}*\n\nهل التخمين صح؟`,
    options: [
      { label: "✅ صح", command: "مارد", args: "صح" },
      { label: "❌ غلط", command: "مارد", args: "غلط" },
    ],
    controls: [{ label: "🗑 إنهاء", command: "مارد", args: "حذف" }],
  };
}

export function akinatorEndKeyboard({ owners }) {
  return {
    gameId: gameIdFor("akinator", owners),
    owners,
    title: "🔮 المارد",
    body: "انتهت الجولة.",
    controls: [
      { label: "🔁 العب تاني", command: "مارد", args: "ابدا" },
      { label: "🎮 الألعاب", menu: GAMES_SECTION },
    ],
  };
}

export default { gameIdFor, launchers, rpsKeyboard, guessKeyboard, guessCandidates, mathLevelKeyboard, mathQuestionKeyboard, mathEndKeyboard, mathChoices, akinatorQuestionKeyboard, akinatorGuessKeyboard, akinatorEndKeyboard };
