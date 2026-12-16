# تسجيل الدخول بجوجل

الزر بيظهر في صفحة `/login` جنب تسجيل الدخول باسم المستخدم، وبيستخدم Google OAuth 2.0 (authorization code) عن طريق راوت في نفس تطبيق اللوحة على `/auth/google/callback`. مفيش خدمة جديدة ومفيش بورت جديد.

اللي بيدخل: الإيميلات اللي في `GOOGLE_ALLOWED_EMAILS` بس، والجلسة بتتفتح على حساب المطور (owner) الموجود في اللوحة. أي إيميل تاني بيترفض برسالة عربية. تسجيل الدخول باسم المستخدم وكلمة السر شغال زي ما هو في كل الأحوال، فمش ممكن تقفل نفسك برة اللوحة.

## 1. مشروع في Google Cloud

1. افتح <https://console.cloud.google.com>.
2. من فوق، اختار المشاريع، بعدين **New Project**، وسمّيه مثلا `Asta Bot`، واضغط **Create**.

## 2. شاشة الموافقة (OAuth consent screen)

1. من القائمة: **APIs & Services** ثم **OAuth consent screen**.
2. اختار **External**، واضغط **Create**.
3. املأ: اسم التطبيق (`Asta Bot`)، إيميل الدعم، وإيميل المطور. احفظ.
4. من صفحة **Audience** (أو **Test users** حسب شكل الصفحة): **Add users**، وضيف الإيميل اللي هتدخل بيه (مثلا `khalidhishamali@gmail.com`). طول ما التطبيق في وضع **Testing**، الإيميلات دي بس هي اللي تقدر تدخل.

## 3. عميل OAuth

1. **APIs & Services** ثم **Credentials** ثم **Create credentials** ثم **OAuth client ID**.
2. Application type: **Web application**. سمّيه `Asta Bot Dashboard`.
3. في **Authorized redirect URIs** ضيف السطر ده بالحرف:

   ```
   https://astabot.indevs.in/auth/google/callback
   ```

   لازم يطابق `GOOGLE_REDIRECT_URI` بالحرف، وإلا جوجل هترفض بـ `redirect_uri_mismatch`.
4. اضغط **Create**، وانسخ **Client ID** و **Client secret**.

## 4. القيم على السيرفر

في `.env` بتاع البوت:

```
GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxxxxxxx
GOOGLE_REDIRECT_URI=https://astabot.indevs.in/auth/google/callback
GOOGLE_ALLOWED_EMAILS=khalidhishamali@gmail.com
```

`GOOGLE_ALLOWED_EMAILS` بياخد أكتر من إيميل مفصولين بفاصلة، بحروف صغيرة. ولو عايز الجلسة تتفتح على حساب معيّن غير حساب المطور الأساسي، ضيف `GOOGLE_OWNER_USERNAME=<اسم المستخدم في اللوحة>` بشرط إن دوره `owner`.

## 5. بعد الرفع

ريستارت للوحة، وبعدها زرار **تسجيل الدخول بجوجل** بيظهر في صفحة الدخول. لو أي واحد من المتغيرات ناقص أو غلط، الزر مش بيظهر واللوحة شغالة زي الأول بالظبط.

## رسائل الخطأ

| الرسالة | السبب |
| --- | --- |
| الإيميل اللي دخلت بيه مش مسموح له بالدخول للوحة | الإيميل مش في `GOOGLE_ALLOWED_EMAILS` |
| الإيميل مسموح، بس حساب المطور مش موجود في اللوحة | الإيميل مسموح، بس مفيش حساب owner مطابق في `admin.json` |
| انتهت صلاحية محاولة الدخول | الصفحة قعدت مفتوحة أكتر من 10 دقايق، أو الكوكيز متقفلة |
| معرفناش نكمّل تسجيل الدخول بجوجل دلوقتي | تبادل الكود مع جوجل فشل (إعدادات أو شبكة) |
| محاولات كتير في وقت قصير | نفس حد المحاولات بتاع تسجيل الدخول العادي |

## ملاحظات أمان

- الـ client secret بيتقرا من البيئة على السيرفر بس، ومش بيوصل للمتصفح ولا بيتخزن في الكود.
- كل محاولة ليها `state` عشوائي بيتقارن بكوكي `HttpOnly` وبيتستهلك مرة واحدة.
- تبادل الكود بيحصل على السيرفر، والـ id_token بيتحقق منه (توقيع جوجل، الجمهور، المُصدر، الصلاحية، `email_verified`).
- مفيش أي `redirect` بيتبني من مدخلات المستخدم، فمفيش open redirect.
- مفيش حساب بيتعمل تلقائي من جوجل.
