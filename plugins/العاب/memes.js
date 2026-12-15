import { ASTA } from "../../utils/astaText.js";

export const AstaPlugin = {
  command: ["ميمز", "الميمز"],
  description: "صورة ميم عشوائية",
  elite: "off",
  group: false,
  prv: false,
  lock: "off",
  dev: "off",
  cooldown: 2000,
};

// معرّفات الصور (بدون تكرار - الـSet يشيل المكرر)
const IDS = `
bdbdda3294d2f65bd5c23 79472b6a1ae9208339e8d 04f1cbac5342f631306b1 a1cae6b105bf11c5cd35f 855eb59de3efa1c343852
b778d3e166d015744f803 522cba3b013deb912b670 bbb2a3c02e5c0e3b44b46 fec2c6bb18eb55b706ebf 10e1e9742c20f2b472b85
d2632bd14d4f58ad4d2a5 1c8ffe52df95f982a4479 1d31d899d32fcde8a1917 eeda4919ca224672e531c a92695904d1afbeacefe1
77abbc4d8857b07ec2975 d14581c30c22882ed5bdd bd3d0cdb1001a95ecb23a 691b4f81349158ea567b3 d51e27f968ddfe9355b37
8304d127b062df9a30211 c0b210e135bba30d0d98c 262246248cf2fc2ec8c15 b02afc8cc380e77d9bd46 8e20dcd2f3eafbfa8959f
8e26a3c5a3ce6ce5494b9 caa5ab0534291faebc2ac 33ea0c1803e1876b1a446 367b322fbbfc9bd59ec67 d9127ea1389abaacb5ffa
260f66ab9627e34d25135 a646c2e04149e51a0b1f7 6f0eb3f5c166e3424641a bc4d7e99023bd9081eed8 d96eb83dbeb9acb2cc724
63f9e43cecddb02030639 50eb92b1f92e8fd3eddfe 1d635087d4323a5cc13e2 17e1eeb1cac42a2c4c980 6e28ba52901ebe9329466
e8cab17d03a4a70fb6a7d 464f69ff5a2e5b360be90 f2b4a547cde3104d465d6 5104c56e322f21061cb88 226225ea7df934f81c06a
4554e95993f0a68e3c1e4 f92b992ec5778364a53e2 7cb8c62a834c725e4f9d8 52685cf01fc3b883dcf21 985846b2beffc26e1686a
40951997ad53141cd99cb 4c027d0666c5513634a83 25a14cd4fff811de1475f 645de7e8ce68ade591bb2 4b540ca77c8b2a1d1ec57
53a5a6a5b2d71c6d3c163 48571aa7be63a3de59ff2 553bca98fe9dec4270ad7 87a7bda3cfde01d2348ed 7c24e7540548c2d74d424
60eeedd13a6bb5be507b5 328d7865de1bd1971a557 e4b0461725fc22520eda9 9bb6046502993d6ce6518 8890c73047805cf78c00a
dc81295351494c2a1c472 4232a1c385ff9da68aef6 ea550661d8ab4b84c6296 8b2190dc849e24972152c f207b57a1f51412a203e7
cf2fccd900ff2d0d131a1 940e82466ed78e975a745 b0c749d5e802332dcc11f 769d89ef7f7336bd05a80 f9138226511b3a30e958b
8281fdf957ebca93aec0f 3c6dd91466c9ed89d2bf7 8bcad0c566c5f51ffe5bb 4ac11fe77b659d5168b1e c3fcd3e486c6a3bee6f4f
31de70933034c724b74f1 2d249ca2b62c18af6baa3 ef8ebed7d971ce6de5ee9 777fb5cb0f6be330f9b8a 20aef78978a92b8b0444b
20bc0e05daf3272ea89b9 a915d3752bac387b81adf c20048814324dd1a1bb77 3b945a8a14851ece29de7 abf7e03745ca2d298a9c1
13e4a77349596c5ab8a79 32bc65b3c0baa1eb6c284 1c231e0675b7f6edd579a c564473a41ab8405dc3b9 aa8bd2a777b01d0b24f4d
59c075e64bdd0e17b659f f7c59f1787705d36043ca d9153d75fc60d64026525 1c678a25b8b6482bc3cba cbc63680e04511756d57a
58081f8a94dbd1d1caf40 e1539e82d5bc96bc9f15e 36efa93ee22207c36ad2d 6df3e879dd9c2e908859f 65dc15eb996d69742fcb9
986928ae97ba48c5f54be 92379479bbe99f312f13f c46fda1ffbbaa3c406a29 0d32e11e4a0dae13dac3d 13a65df594224f0c46561
17d2fd7d6e0fbfe0d74dd 98acc5caa337ba06407b5 102561f89b0967f27ce63 e4f06eb175994ef6ebd41 bf3a36c8f30e56dcbbfa5
3a5b3ea59347b2f8fb805 60262d7d56b4352993e88
`;
const MEMES = [...new Set(IDS.split(/\s+/).filter(Boolean))].map((id) => `https://telegra.ph/file/${id}.jpg`);

const CAPTION = `*😂 ميمز عشوائي*\n━━━━━━━━━━━━\n🎭 استمتع بالميمز\n━━━━━━━━━━━━\n_${ASTA}_`;

export default {
  AstaPlugin,

  async execute({ sock, msg }) {
    const chatId = msg.key.remoteJid;

    // بعض الصور القديمة ممكن تكون اتشالت من الاستضافة - جرّب لحد 3 صور مختلفة
    const tried = new Set();
    let lastErr = null;
    while (tried.size < Math.min(3, MEMES.length)) {
      const url = MEMES[Math.floor(Math.random() * MEMES.length)];
      if (tried.has(url)) continue;
      tried.add(url);
      try {
        await sock.sendMessage(chatId, { image: { url }, caption: CAPTION }, { quoted: msg });
        await sock.sendMessage(chatId, { react: { text: "😂", key: msg.key } }).catch(() => {});
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    console.error("[memes] كل المحاولات فشلت:", lastErr?.message || lastErr);
    await sock.sendMessage(chatId, { text: "❌ تعذّر تحميل الميم حاليًا، جرّب مرة تانية." }, { quoted: msg });
  },
};
