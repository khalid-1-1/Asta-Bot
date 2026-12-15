export const TRAITS = {
  // === الصفات الأساسية ===
  real:      ['هل شخصيتك إنسان حقيقي (مش شخصية خيالية)؟'],
  male:      ['هل شخصيتك ذكر؟'],
  alive:     ['هل شخصيتك لسه على قيد الحياة؟', ['real', 'yes']],
  old:       ['هل عاشت شخصيتك قبل القرن العشرين؟', ['real', 'yes']],
  bald:      ['هل شخصيتك أصلع؟', ['male', 'yes']],
  blond:     ['هل شعرها أصفر أو فاتح؟', ['real', 'no']],

  // === الجنسيات والمناطق ===
  arab:      ['هل شخصيتك عربية؟', ['real', 'yes']],
  egyptian:  ['هل شخصيتك مصرية؟', ['arab', 'yes']],
  morocco:   ['هل شخصيتك مغربية؟', ['arab', 'yes']],
  saudi:     ['هل شخصيتك سعودية؟', ['arab', 'yes']],
  lebanese:  ['هل شخصيتك لبنانية؟', ['arab', 'yes']],
  syrian:    ['هل شخصيتك سورية؟', ['arab', 'yes']],
  algerian:  ['هل شخصيتك جزائرية؟', ['arab', 'yes']],
  africa:    ['هل شخصيتك أفريقية؟', ['real', 'yes']],
  western:   ['هل شخصيتك أوروبية أو من الأمريكتين؟', ['real', 'yes']],
  latin:     ['هل شخصيتك من أمريكا اللاتينية؟', ['real', 'yes']],
  asian:     ['هل شخصيتك آسيوية؟', ['real', 'yes']],
  argentina: ['هل هو أرجنتيني؟', ['latin', 'yes']],
  brazil:    ['هل هو برازيلي؟', ['latin', 'yes']],
  france:    ['هل هو فرنسي؟', ['western', 'yes']],
  portugal:  ['هل هو برتغالي؟', ['western', 'yes']],
  english:   ['هل شخصيتك بريطانية؟', ['western', 'yes']],
  spanish:   ['هل هو إسباني؟', ['western', 'yes']],

  // === الرياضة ===
  athlete:   ['هل شخصيتك رياضي (غير كرة القدم)؟', ['real', 'yes']],
  football:  ['هل شخصيتك لاعب كرة قدم؟', ['real', 'yes']],
  retired:   ['هل اعتزل اللعب؟', ['football', 'yes']],
  worldcup:  ['هل فاز بكأس العالم؟', ['football', 'yes']],
  goalkeeper:['هل هو حارس مرمى؟', ['football', 'yes']],
  realmadrid:['هل لعب لريال مدريد؟', ['football', 'yes']],
  barcelona: ['هل لعب لبرشلونة؟', ['football', 'yes']],
  pharaoh:   ['هل يُلقَّب بـ"الفرعون المصري"؟', ['egyptian', 'yes']],
  basketball:['هل بيلعب كرة السلة؟', ['athlete', 'yes']],
  combat:    ['هل هو مقاتل أو ملاكم؟', ['athlete', 'yes']],
  wrestling: ['هل هو مصارع في WWE؟', ['combat', 'yes']],

  // === الفن والترفيه ===
  singer:    ['هل شخصيتك مغني/مغنية؟', ['real', 'yes']],
  rapper:    ['هل بيغني راب؟', ['singer', 'yes']],
  generation:['هل يُلقَّب بـ"نجم الجيل"؟', ['singer', 'yes']],
  actor:     ['هل شخصيتك ممثل/ممثلة؟', ['real', 'yes']],
  action:    ['هل اشتهر بأفلام الأكشن والحركة؟', ['actor', 'yes']],
  comedy:    ['هل بيشتهر بالكوميديا؟', ['actor', 'yes']],
  saidi:     ['هل اشتهر بدور شاب صعيدي في أحد أفلامه؟', ['comedy', 'yes']],
  lembi:     ['هل اشتهر بشخصية "اللمبي"؟', ['comedy', 'yes']],
  zaeem:     ['هل يُلقَّب بـ"الزعيم"؟', ['actor', 'yes']],
  ironman:   ['هل لعب دور "الرجل الحديدي"؟', ['actor', 'yes']],
  mission:   ['هل اشتهر بسلسلة أفلام "ميشن إمبوسيبل"؟', ['actor', 'yes']],
  titanic:   ['هل مثّل في فيلم "تايتانيك"؟', ['actor', 'yes']],
  director:  ['هل شخصيتك مخرج أفلام؟', ['real', 'yes']],
  writer:    ['هل شخصيتك كاتب أو مؤلف؟', ['real', 'yes']],

  // === يوتيوب وصناع المحتوى ===
  youtuber:  ['هل شخصيتك صانع محتوى على يوتيوب أو تيك توك؟', ['real', 'yes']],
  charity:   ['هل اشتهر بتحديات وتوزيع جوايز وفلوس؟', ['youtuber', 'yes']],
  gaming:    ['هل بيقدم محتوى ألعاب؟', ['youtuber', 'yes']],

  // === قادة وعلماء وتاريخ ===
  leader:    ['هل شخصيتك قائد أو زعيم سياسي؟', ['real', 'yes']],
  royal:     ['هل هي من العائلة الملكية (ملك/ملكة/أمير)؟', ['real', 'yes']], // يمكن استخدامها للخيال أيضاً
  scientist: ['هل شخصيتك عالم أو مخترع؟', ['real', 'yes']],
  relativity:['هل اشتهر بنظرية النسبية؟', ['scientist', 'yes']],
  electric:  ['هل اشتهر باختراعات الكهرباء؟', ['scientist', 'yes']],
  tech:      ['هل شخصيتك من عالم التكنولوجيا والأعمال؟', ['real', 'yes']],
  microsoft: ['هل أسس شركة مايكروسوفت؟', ['tech', 'yes']],

  // === خيال (أنمي، كرتون، أفلام، كوميكس) ===
  anime:     ['هل شخصيتك من الأنمي؟', ['real', 'no']],
  cartoon:   ['هل شخصيتك كرتونية (رسوم متحركة غربية)؟', ['real', 'no']],
  comics:    ['هل شخصيتك من عالم الكوميكس/الأبطال الخارقين؟', ['real', 'no']],
  game:      ['هل شخصيتك من لعبة فيديو؟', ['real', 'no']],
  movie:     ['هل شخصيتك من فيلم خيالي؟', ['real', 'no']],
  animal:    ['هل شخصيتك حيوان أو مخلوق مش بشري؟', ['real', 'no']],
  
  // === خصائص خيالية ===
  powers:    ['هل عندها قوى خارقة أو سحرية؟', ['real', 'no']],
  magic:     ['هل تستخدم السحر أو التعاويذ؟', ['powers', 'yes']],
  flies:     ['هل بتطير؟', ['real', 'no']],
  sword:     ['هل بتستخدم سيف؟', ['real', 'no']],
  gun:       ['هل بتستخدم مسدس أو أسلحة نارية؟', ['real', 'no']],
  villain:   ['هل شخصيتك شريرة؟', ['real', 'no']],
  hero:      ['هل شخصيتك بطل خير في قصتها؟', ['real', 'no']],
  genius:    ['هل شخصيتك عبقرية ومعروفة بذكائها؟', ['real', 'no']],
  pirate:    ['هل هي قرصان أو من عالم القراصنة؟', ['real', 'no']],
  god:       ['هل شخصيتك إله في الأساطير أو الألعاب؟', ['real', 'no']],

  // === مسلسلات وأعمال محددة ===
  disney:    ['هل من إنتاج ديزني؟', ['real', 'no']],
  chase:     ['هل مشهورة بمطاردة قط وفأر؟', ['cartoon', 'yes']],
  web:       ['هل بتطلّع خيوط من إيديها؟', ['comics', 'yes']],
  ninja:     ['هل هي من عالم النينجا؟', ['anime', 'yes']],
  akatsuki:  ['هل هو عضو في منظمة أكاتسوكي؟', ['ninja', 'yes']],
  uchiha:    ['هل هي من عائلة أوتشيها؟', ['ninja', 'yes']],
  dragonball:['هل هي من مسلسل دراغون بول؟', ['anime', 'yes']],
  onepiece:  ['هل هي من مسلسل ون بيس؟', ['anime', 'yes']],
  aot:       ['هل هي من مسلسل هجوم العمالقة؟', ['anime', 'yes']],
  deathnote: ['هل هي من مسلسل ديث نوت؟', ['anime', 'yes']],
  hunter:    ['هل هي من أنمي هنتر إكس هنتر؟', ['anime', 'yes']],
  demonslayer:['هل هي من أنمي قاتل الشياطين؟', ['anime', 'yes']],
};

const C = (name, ...traits) => ({ name, traits: new Set(traits) });

export const CHARACTERS = [
  // ==================== [ كرة القدم العالمية ] ====================
  C('ميسي', 'real', 'male', 'alive', 'western', 'latin', 'argentina', 'football', 'worldcup', 'barcelona'),
  C('كريستيانو رونالدو', 'real', 'male', 'alive', 'western', 'portugal', 'football', 'realmadrid'),
  C('نيمار', 'real', 'male', 'alive', 'western', 'latin', 'brazil', 'football', 'barcelona'),
  C('مبابي', 'real', 'male', 'alive', 'western', 'france', 'football', 'worldcup', 'realmadrid'),
  C('هالاند', 'real', 'male', 'alive', 'western', 'football', 'english'),
  C('زيدان', 'real', 'male', 'alive', 'western', 'france', 'football', 'retired', 'worldcup', 'realmadrid', 'bald'),
  C('مارادونا', 'real', 'male', 'western', 'latin', 'argentina', 'football', 'retired', 'worldcup'),
  C('بيليه', 'real', 'male', 'western', 'latin', 'brazil', 'football', 'retired', 'worldcup'),
  C('كريم بنزيما', 'real', 'male', 'alive', 'western', 'france', 'football', 'realmadrid', 'arab', 'algerian'), // أصول جزائرية
  C('لوكا مودريتش', 'real', 'male', 'alive', 'western', 'football', 'realmadrid'),
  C('كيفين دي بروين', 'real', 'male', 'alive', 'western', 'football'),
  C('مانويل نوير', 'real', 'male', 'alive', 'western', 'football', 'goalkeeper', 'worldcup'),
  C('رونالدينيو', 'real', 'male', 'alive', 'western', 'latin', 'brazil', 'football', 'retired', 'worldcup', 'barcelona'),
  C('إبراهيموفيتش', 'real', 'male', 'alive', 'western', 'football', 'retired'),
  C('سيرجيو راموس', 'real', 'male', 'alive', 'western', 'spanish', 'football', 'worldcup', 'realmadrid'),

  // ==================== [ كرة القدم العربية ] ====================
  C('محمد صلاح', 'real', 'male', 'alive', 'arab', 'egyptian', 'africa', 'football', 'pharaoh'),
  C('محمد أبو تريكة', 'real', 'male', 'alive', 'arab', 'egyptian', 'africa', 'football', 'retired'),
  C('رياض محرز', 'real', 'male', 'alive', 'arab', 'algerian', 'africa', 'football'),
  C('ياسين بونو', 'real', 'male', 'alive', 'arab', 'morocco', 'africa', 'football', 'goalkeeper'),
  C('أشرف حكيمي', 'real', 'male', 'alive', 'arab', 'morocco', 'africa', 'football'),
  C('محمود تريزيجيه', 'real', 'male', 'alive', 'arab', 'egyptian', 'africa', 'football'),
  C('عصام الحضري', 'real', 'male', 'alive', 'arab', 'egyptian', 'africa', 'football', 'goalkeeper', 'retired'),
  C('سالم الدوسري', 'real', 'male', 'alive', 'arab', 'saudi', 'asian', 'football'),
  C('ماجد عبد الله', 'real', 'male', 'alive', 'arab', 'saudi', 'asian', 'football', 'retired'),
  C('حكيم زياش', 'real', 'male', 'alive', 'arab', 'morocco', 'africa', 'football'),

  // ==================== [ رياضات أخرى ] ====================
  C('محمد علي كلاي', 'real', 'male', 'western', 'athlete', 'combat'),
  C('مايك تايسون', 'real', 'male', 'alive', 'western', 'athlete', 'combat'),
  C('حبيب نورمحمدوف', 'real', 'male', 'alive', 'athlete', 'combat'),
  C('ليبرون جيمس', 'real', 'male', 'alive', 'western', 'athlete', 'basketball'),
  C('مايكل جوردان', 'real', 'male', 'alive', 'western', 'athlete', 'basketball', 'retired'),
  C('كوبي براينت', 'real', 'male', 'western', 'athlete', 'basketball'),
  C('جون سينا', 'real', 'male', 'alive', 'western', 'athlete', 'combat', 'wrestling', 'actor'),
  C('ذا روك (دواين جونسون)', 'real', 'male', 'alive', 'western', 'athlete', 'combat', 'wrestling', 'actor', 'action', 'bald'),
  C('أندرتيكر', 'real', 'male', 'alive', 'western', 'athlete', 'combat', 'wrestling'),

  // ==================== [ ممثلون ومخرجون عرب ] ====================
  C('عادل إمام', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'comedy', 'zaeem'),
  C('أحمد حلمي', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'comedy'),
  C('محمد هنيدي', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'comedy', 'saidi'),
  C('محمد سعد', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'comedy', 'lembi'),
  C('كريم عبد العزيز', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor'),
  C('أحمد السقا', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'action'),
  C('أمير كرارة', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'action'),
  C('أحمد مكي', 'real', 'male', 'alive', 'arab', 'egyptian', 'actor', 'comedy', 'rapper'),
  C('ياسمين عبد العزيز', 'real', 'alive', 'arab', 'egyptian', 'actor', 'comedy'),
  C('منى زكي', 'real', 'alive', 'arab', 'egyptian', 'actor'),
  C('أحمد زكي', 'real', 'male', 'arab', 'egyptian', 'actor'),
  C('محمود عبد العزيز', 'real', 'male', 'arab', 'egyptian', 'actor'),
  C('نور الشريف', 'real', 'male', 'arab', 'egyptian', 'actor'),
  C('عمر الشريف', 'real', 'male', 'arab', 'egyptian', 'actor'),
  C('حسن حسني', 'real', 'male', 'arab', 'egyptian', 'actor', 'comedy'),
  C('دنيا سمير غانم', 'real', 'alive', 'arab', 'egyptian', 'actor', 'comedy', 'singer'),

  // ==================== [ مغنون عرب ] ====================
  C('عمرو دياب', 'real', 'male', 'alive', 'arab', 'egyptian', 'singer'),
  C('تامر حسني', 'real', 'male', 'alive', 'arab', 'egyptian', 'singer', 'actor', 'generation'),
  C('أم كلثوم', 'real', 'arab', 'egyptian', 'singer', 'old'),
  C('عبد الحليم حافظ', 'real', 'male', 'arab', 'egyptian', 'singer', 'actor'),
  C('فيروز', 'real', 'alive', 'arab', 'lebanese', 'singer'),
  C('نانسي عجرم', 'real', 'alive', 'arab', 'lebanese', 'singer'),
  C('إليسا', 'real', 'alive', 'arab', 'lebanese', 'singer'),
  C('وائل كفوري', 'real', 'male', 'alive', 'arab', 'lebanese', 'singer'),
  C('جورج وسوف', 'real', 'male', 'alive', 'arab', 'syrian', 'singer'),
  C('أصالة', 'real', 'alive', 'arab', 'syrian', 'singer'),
  C('شيرين عبد الوهاب', 'real', 'alive', 'arab', 'egyptian', 'singer'),
  C('كاظم الساهر', 'real', 'male', 'alive', 'arab', 'singer'),
  C('محمد عبده', 'real', 'male', 'alive', 'arab', 'saudi', 'singer'),
  C('عبد المجيد عبد الله', 'real', 'male', 'alive', 'arab', 'saudi', 'singer'),
  C('محمد رمضان', 'real', 'male', 'alive', 'arab', 'egyptian', 'singer', 'actor', 'rapper'),
  C('ويجز', 'real', 'male', 'alive', 'arab', 'egyptian', 'singer', 'rapper'),

  // ==================== [ ممثلون ومغنون عالميون ] ====================
  C('روبرت داوني جونيور', 'real', 'male', 'alive', 'western', 'actor', 'ironman'),
  C('توم كروز', 'real', 'male', 'alive', 'western', 'actor', 'mission', 'action'),
  C('ليوناردو دي كابريو', 'real', 'male', 'alive', 'western', 'actor', 'titanic'),
  C('براد بيت', 'real', 'male', 'alive', 'western', 'actor'),
  C('جوني ديب', 'real', 'male', 'alive', 'western', 'actor'),
  C('كيانو ريفز', 'real', 'male', 'alive', 'western', 'actor', 'action'),
  C('ويل سميث', 'real', 'male', 'alive', 'western', 'actor', 'singer', 'rapper'),
  C('مورغان فريمان', 'real', 'male', 'alive', 'western', 'actor'),
  C('جاكي شان', 'real', 'male', 'alive', 'asian', 'actor', 'comedy', 'action'),
  C('بروس لي', 'real', 'male', 'asian', 'actor', 'action'),
  C('أنجلينا جولي', 'real', 'alive', 'western', 'actor'),
  C('كريستوفر نولان', 'real', 'male', 'alive', 'western', 'director'),
  C('مايكل جاكسون', 'real', 'male', 'western', 'singer'),
  C('إمينيم', 'real', 'male', 'alive', 'western', 'singer', 'rapper'),
  C('تايلور سويفت', 'real', 'alive', 'western', 'singer'),
  C('شاكيرا', 'real', 'alive', 'western', 'latin', 'singer'),
  C('جاستن بيبر', 'real', 'male', 'alive', 'western', 'singer'),
  C('أديل', 'real', 'alive', 'western', 'english', 'singer'),
  C('بيلي إيليش', 'real', 'alive', 'western', 'singer'),
  C('ذا ويكند', 'real', 'male', 'alive', 'western', 'singer'),

  // ==================== [ يوتيوبرز وصناع محتوى ] ====================
  C('مستر بيست (MrBeast)', 'real', 'male', 'alive', 'western', 'youtuber', 'charity'),
  C('بيوديباي (PewDiePie)', 'real', 'male', 'alive', 'western', 'youtuber', 'gaming'),
  C('آي شو سبيد (IShowSpeed)', 'real', 'male', 'alive', 'western', 'youtuber', 'gaming'),
  C('خابي لام', 'real', 'male', 'alive', 'africa', 'youtuber', 'comedy'),
  C('أبو فلة', 'real', 'male', 'alive', 'arab', 'youtuber', 'charity', 'gaming'),
  C('بندريتا', 'real', 'male', 'alive', 'arab', 'saudi', 'youtuber', 'gaming', 'comedy'),
  C('أحمد أبو الرب', 'real', 'male', 'alive', 'arab', 'youtuber', 'comedy'),
  C('عمر يجرب', 'real', 'male', 'alive', 'arab', 'egyptian', 'youtuber'),
  C('الدحيح (أحمد الغندور)', 'real', 'male', 'alive', 'arab', 'egyptian', 'youtuber', 'genius'),

  // ==================== [ شخصيات تاريخية وعلماء وقادة ] ====================
  C('النبي محمد (ص)', 'real', 'male', 'arab', 'saudi', 'leader', 'old'),
  C('عمر بن الخطاب', 'real', 'male', 'arab', 'leader', 'old'),
  C('صلاح الدين الأيوبي', 'real', 'male', 'arab', 'leader', 'old'),
  C('نابليون بونابرت', 'real', 'male', 'western', 'france', 'leader', 'old'),
  C('كليوباترا', 'real', 'arab', 'egyptian', 'leader', 'royal', 'old'),
  C('الإسكندر الأكبر', 'real', 'male', 'western', 'leader', 'old'),
  C('غاندي', 'real', 'male', 'asian', 'leader', 'old'),
  C('نيلسون مانديلا', 'real', 'male', 'africa', 'leader'),
  C('أينشتاين', 'real', 'male', 'western', 'scientist', 'relativity', 'genius'),
  C('نيوتن', 'real', 'male', 'western', 'english', 'scientist', 'old', 'genius'),
  C('توماس إديسون', 'real', 'male', 'western', 'scientist', 'electric', 'old'),
  C('نيكولا تيسلا', 'real', 'male', 'western', 'scientist', 'electric', 'old', 'genius'),
  C('ستيفن هوكينغ', 'real', 'male', 'western', 'english', 'scientist', 'genius'),
  C('ماري كوري', 'real', 'western', 'scientist', 'old'),
  C('ابن الهيثم', 'real', 'male', 'arab', 'scientist', 'old'),
  C('أحمد زويل', 'real', 'male', 'arab', 'egyptian', 'africa', 'scientist', 'genius'),
  C('نجيب محفوظ', 'real', 'male', 'arab', 'egyptian', 'writer', 'genius'),
  C('وليام شكسبير', 'real', 'male', 'western', 'english', 'writer', 'old'),
  C('ستيف جوبز', 'real', 'male', 'western', 'tech', 'genius'),
  C('إيلون ماسك', 'real', 'male', 'alive', 'western', 'tech', 'genius'),
  C('بيل غيتس', 'real', 'male', 'alive', 'western', 'tech', 'microsoft', 'genius'),
  C('مارك زوكربيرغ', 'real', 'male', 'alive', 'western', 'tech'),

  // ==================== [ أنمي ومانغا ] ====================
  C('غوكو', 'male', 'anime', 'powers', 'flies', 'hero', 'dragonball'),
  C('فيجيتا', 'male', 'anime', 'powers', 'flies', 'dragonball', 'royal'),
  C('فريزا', 'male', 'anime', 'powers', 'flies', 'dragonball', 'villain'),
  C('ناروتو', 'male', 'anime', 'powers', 'hero', 'ninja', 'blond'),
  C('ساسكي', 'male', 'anime', 'powers', 'ninja', 'uchiha', 'sword'),
  C('إيتاتشي', 'male', 'anime', 'powers', 'ninja', 'uchiha', 'akatsuki'),
  C('مادارا', 'male', 'anime', 'powers', 'ninja', 'uchiha', 'villain'),
  C('كاكاشي', 'male', 'anime', 'powers', 'ninja', 'hero'),
  C('لوفي', 'male', 'anime', 'powers', 'hero', 'pirate', 'onepiece'),
  C('زورو', 'male', 'anime', 'pirate', 'sword', 'onepiece', 'hero'),
  C('سانجي', 'male', 'anime', 'pirate', 'onepiece', 'hero', 'blond'),
  C('شانكس', 'male', 'anime', 'pirate', 'sword', 'onepiece'),
  C('إرين ييغر', 'male', 'anime', 'powers', 'aot'),
  C('ليفاي', 'male', 'anime', 'hero', 'sword', 'aot'),
  C('ميكاسا', 'anime', 'hero', 'sword', 'aot'),
  C('غون فريكس', 'male', 'anime', 'powers', 'hero', 'hunter'),
  C('كيلوا زولديك', 'male', 'anime', 'powers', 'hero', 'hunter'),
  C('هيسوكا', 'male', 'anime', 'powers', 'villain', 'hunter'),
  C('لايت ياغامي', 'male', 'anime', 'genius', 'villain', 'deathnote'),
  C('إل (L)', 'male', 'anime', 'genius', 'hero', 'deathnote'),
  C('تانجيرو', 'male', 'anime', 'powers', 'hero', 'sword', 'demonslayer'),
  C('نيزوكو', 'anime', 'powers', 'demonslayer'),
  C('غوجو ساتورو', 'male', 'anime', 'powers', 'hero'),
  C('سايتاما', 'male', 'anime', 'powers', 'hero', 'bald'),
  C('إدوارد إلريك', 'male', 'anime', 'powers', 'hero', 'blond'),
  C('بيكاتشو', 'male', 'anime', 'game', 'animal', 'powers', 'hero'),

  // ==================== [ ألعاب الفيديو ] ====================
  C('ماريو', 'male', 'game', 'hero'),
  C('لويجي', 'male', 'game', 'hero'),
  C('سونيك', 'male', 'game', 'animal', 'powers', 'hero'),
  C('كريتوس', 'male', 'game', 'powers', 'hero', 'god', 'bald', 'sword'),
  C('آرثر مورغان', 'male', 'game', 'hero', 'gun'),
  C('جون مارستون', 'male', 'game', 'hero', 'gun'),
  C('لارا كروفت', 'game', 'hero', 'gun'),
  C('ماستر تشيف', 'male', 'game', 'hero', 'gun'),
  C('جيرالت (ذا ويتشر)', 'male', 'game', 'hero', 'sword', 'powers', 'magic'),
  C('سبايرو', 'male', 'game', 'animal', 'powers', 'flies'),
  C('كراش بانديكوت', 'male', 'game', 'animal', 'hero'),

  // ==================== [ كرتون وديزني ] ====================
  C('ميكي ماوس', 'male', 'cartoon', 'animal', 'hero', 'disney'),
  C('دونالد داك (بطوط)', 'male', 'cartoon', 'animal', 'disney'),
  C('سبونج بوب', 'male', 'cartoon', 'animal', 'hero'),
  C('بسيط نجم', 'male', 'cartoon', 'animal'),
  C('شفيق حبار', 'male', 'cartoon', 'animal'),
  C('توم', 'male', 'cartoon', 'animal', 'villain', 'chase'),
  C('جيري', 'male', 'cartoon', 'animal', 'hero', 'chase'),
  C('باغز باني', 'male', 'cartoon', 'animal', 'hero'),
  C('هومر سيمبسون', 'male', 'cartoon', 'bald'),
  C('بن 10', 'male', 'cartoon', 'hero', 'powers'),
  C('شريك', 'male', 'cartoon', 'movie', 'hero'),
  C('سيمبا', 'male', 'cartoon', 'movie', 'animal', 'hero', 'royal', 'disney'),
  C('إلسا', 'cartoon', 'movie', 'powers', 'hero', 'blond', 'royal', 'disney'),
  C('وودي (حكاية لعبة)', 'male', 'cartoon', 'movie', 'hero', 'disney'),
  C('باز يطير', 'male', 'cartoon', 'movie', 'hero', 'flies', 'disney'),

  // ==================== [ كوميكس وأبطال خارقون ] ====================
  C('باتمان', 'male', 'comics', 'movie', 'hero', 'genius'),
  C('سبايدرمان', 'male', 'comics', 'movie', 'hero', 'powers', 'web'),
  C('الرجل الحديدي', 'male', 'comics', 'movie', 'hero', 'genius', 'powers', 'flies'),
  C('سوبرمان', 'male', 'comics', 'movie', 'hero', 'powers', 'flies'),
  C('كابتن أمريكا', 'male', 'comics', 'movie', 'hero', 'powers'),
  C('ثور', 'male', 'comics', 'movie', 'hero', 'powers', 'god', 'flies', 'blond'),
  C('هالك', 'male', 'comics', 'movie', 'hero', 'powers'),
  C('وولفرين', 'male', 'comics', 'movie', 'hero', 'powers'),
  C('ديدبول', 'male', 'comics', 'movie', 'hero', 'powers', 'comedy', 'sword', 'gun'),
  C('ووندر وومان', 'comics', 'movie', 'hero', 'powers', 'god'),
  C('ذا فلاش', 'male', 'comics', 'movie', 'hero', 'powers'),
  C('الجوكر', 'male', 'comics', 'movie', 'villain', 'genius'),
  C('ثانوس', 'male', 'comics', 'movie', 'villain', 'powers'),

  // ==================== [ شخصيات أفلام خيالية ] ====================
  C('هاري بوتر', 'male', 'movie', 'hero', 'powers', 'magic'),
  C('فولدمورت', 'male', 'movie', 'villain', 'powers', 'magic', 'bald'),
  C('دارث فيدر', 'male', 'movie', 'villain', 'powers', 'sword'),
  C('لوك سكاي ووكر', 'male', 'movie', 'hero', 'powers', 'sword'),
  C('جاك سبارو', 'male', 'movie', 'pirate', 'hero', 'sword'),
  C('جون ويك', 'male', 'movie', 'hero', 'gun', 'action'),
  C('جيمس بوند', 'male', 'movie', 'hero', 'gun', 'action'),
];

const ANSWER_VALUE = { yes: 1, no: 0, prob: 0.75, probno: 0.25 }; // idk = بدون تأثير
const MAX_QUESTIONS = 22;
const SHARPNESS = 2.2; // كل ما زاد، تسامح أقل مع الإجابات المتعارضة

export function createGame() {
  return { asked: [], excluded: [] }; // [{ trait, answer }]
}

function weights(state, pool = CHARACTERS) {
  const excluded = new Set(state.excluded || []);
  return pool.filter((c) => !excluded.has(c.name)).map((c) => {
    let penalty = 0;
    for (const { trait, answer } of state.asked) {
      const v = ANSWER_VALUE[answer];
      if (v === undefined) continue; // idk
      penalty += Math.abs(v - (c.traits.has(trait) ? 1 : 0));
    }
    return { c, w: Math.exp(-SHARPNESS * penalty) };
  });
}

function satisfied(state, req) {
  if (!req) return true;
  const [trait, want] = req;
  const a = state.asked.find((x) => x.trait === trait);
  if (!a) return false;
  return want === 'yes' ? (a.answer === 'yes' || a.answer === 'prob') : (a.answer === 'no' || a.answer === 'probno');
}

export function bestGuess(state) {
  const ws = weights(state);
  if (!ws.length) return { character: null, confidence: 0 };
  const total = ws.reduce((s, x) => s + x.w, 0) || 1;
  ws.sort((a, b) => b.w - a.w);
  return { character: ws[0].c, confidence: ws[0].w / total };
}

/** { question, trait } للسؤال الجاي، أو { guess } لو جاهز يخمّن. */
export function next(state) {
  const step = state.asked.length;
  const { character, confidence } = bestGuess(state);
  if (!character) return { giveUp: true };
  if (step >= MAX_QUESTIONS || (step >= 10 && confidence >= 0.88)) return { guess: character, confidence };

  const ws = weights(state);
  const total = ws.reduce((s, x) => s + x.w, 0) || 1;
  const askedTraits = new Set(state.asked.map((a) => a.trait));

  let best = null;
  for (const [trait, [text, req]] of Object.entries(TRAITS)) {
    if (askedTraits.has(trait) || !satisfied(state, req)) continue;
    const yes = ws.reduce((s, x) => s + (x.c.traits.has(trait) ? x.w : 0), 0) / total;
    if (yes < 0.02 || yes > 0.98) continue; // مفيش فايدة من السؤال ده
    const score = Math.abs(yes - 0.5) + Math.random() * 0.02;
    if (!best || score < best.score) best = { trait, text, score };
  }
  if (!best) return { guess: character, confidence };
  return { trait: best.trait, question: best.text };
}

export function answer(state, trait, ans) {
  state.asked.push({ trait, answer: ans });
}

export function back(state) {
  return state.asked.pop() || null;
}

export default { TRAITS, CHARACTERS, createGame, next, answer, back, bestGuess };