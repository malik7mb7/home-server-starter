<div dir="rtl">

# دليل الإعداد

يحوّل هذا الدليل حاسوباً قديماً إلى خادم منزلي لملفاتك وصورك. لا تصل إليه إلا أجهزتك أنت، عبر Tailscale، ولا يُفتح أي منفذ في الراوتر.

[English guide](setup-guide.md)

## ما الذي ستحصل عليه

| الخدمة | وظيفتها | العنوان |
|---|---|---|
| Immich | نسخ الصور والفيديو من الهواتف احتياطياً، مع الألبومات والبحث | `https://<server-name>` |
| Syncthing | مزامنة المجلدات بين حواسيبك والخادم | `https://<server-name>:8443` |
| Caddy | تقديم الخدمتين عبر HTTPS بشهادات من Tailscale | - |
| restic | نسخ احتياطية مشفّرة إلى قرص ثانٍ وإلى مكان آخر | يعمل من `scripts/backup.sh` |

## قبل البدء

- حاسوب بمعمارية 64 بت يبقى قيد التشغيل. يحتاج Immich إلى 6 غيغابايت من الذاكرة ونواتين على الأقل (ويُنصح بـ 8 غيغابايت وأربع نوى). أما Syncthing وحده فيحتاج إلى أقل من ذلك بكثير.
- قرص ثانٍ للنسخ الاحتياطية (يصلح قرص USB)، وحاسوب ثانٍ في مكان آخر للنسخة الخارجية، مثل حاسوب صغير في بيت أحد الأقارب.
- نظام Debian أو Ubuntu حديث على الخادم.
- حساب في Tailscale.

## 1. تثبيت Docker Engine بالإصدار 28 أو أحدث

اتبع الدليل الرسمي لنظامك: <https://docs.docker.com/engine/install/>. ثم تحقّق:

```sh
docker version --format '{{.Server.Version}}'   # 28.0.0 أو أحدث
docker compose version
```

الإصدار 28 شرط. فقبل Docker Engine 28.0.0 كان بوسع الحواسيب الأخرى في الشبكة المحلية نفسها الوصول إلى منفذ منشور على `127.0.0.1` ([ملاحظات إصدار Docker Engine 28](https://docs.docker.com/engine/release-notes/28/)).

أبقِ مجموعة `docker` فارغة. فكل من يستطيع تشغيل `docker` يملك صلاحيات المدير على الخادم، ويعرض الأمر `docker inspect` كل متغيرات البيئة في الحاوية، ومنها `DB_PASSWORD`. أما كلمة مرور restic فهي سرّ من أسرار Compose، فلا تظهر هناك.

## 2. تثبيت Tailscale وتفعيل HTTPS

1. ثبّت Tailscale بالتعليمات الرسمية: <https://tailscale.com/download/linux>.
2. اربط الخادم: `sudo tailscale up`.
3. في لوحة إدارة Tailscale افتح **DNS**، وفعّل **MagicDNS**، ثم **Enable HTTPS**.
4. في لوحة الإدارة افتح **Machines**، ثم قائمة الخادم، واختر **Disable key expiry**. وإلا خرج الخادم من شبكتك عند انتهاء صلاحية مفتاحه، ولن يصل إليه أحد حتى يسجّل أحدهم الدخول عليه من جديد.
5. سجّل عنوان الخادم واسمه:

   ```sh
   tailscale ip -4          # مثلاً 100.101.102.103
   ```

   استخدم هذا العنوان بعينه. فبعض مزوّدي الإنترنت يعطون الراوترات عناوين من النطاق نفسه (100.64.0.0/10)، فليس كل عنوان يبدأ بـ 100 عنواناً من Tailscale. ويظهر الاسم الكامل في لوحة الإدارة تحت **Machines**، مثل `home.tail1234.ts.net`.

> تُنشر أسماء الأجهزة في سجلات الشفافية العامة للشهادات (Certificate Transparency) عند إصدار شهادات HTTPS. اختر اسماً لا يكشف شيئاً خاصاً.

ثبّت Tailscale على هاتفك وحاسوبك المحمول أيضاً، وسجّل الدخول بالحساب نفسه. لا تصل إلى الخادم إلا الأجهزة المسجّلة في شبكتك.

### السماح لـ Caddy بجلب الشهادات فقط

يعمل Caddy بالمستخدم الثابت 10443، لا بصلاحيات المدير. اسمح لهذا المستخدم بجلب شهادات HTTPS من Tailscale بإضافة هذا السطر إلى `/etc/default/tailscaled`، ثم أعد تشغيل Tailscale:

```sh
echo 'TS_PERMIT_CERT_UID=10443' | sudo tee -a /etc/default/tailscaled
sudo systemctl restart tailscaled
```

عندئذ يستطيع Caddy طلب الشهادات، لكنه لا يستطيع تغيير إعدادات Tailscale مثل Funnel الذي ينشر الخدمة على الإنترنت.

### تشغيل Docker بعد Tailscale

المنافذ مربوطة بعنوان Tailscale. فإذا بدأ Docker قبل أن يحصل Tailscale على عنوانه، تعذّر تشغيل الحاويات. اجعل Docker ينتظره:

```sh
sudo systemctl edit docker.service
```

أضف هذه الأسطر في الجزء الفارغ أعلى الملف، ثم احفظه:

```ini
[Unit]
After=tailscaled.service
Wants=tailscaled.service

[Service]
ExecStartPre=/bin/sh -c 'for i in $(seq 1 60); do tailscale ip -4 >/dev/null 2>&1 && exit 0; sleep 1; done; exit 0'
```

فينتظر Docker عنوان Tailscale مدة أقصاها دقيقة واحدة.

## 3. تثبيت Node.js بالإصدار 22 أو أحدث

يحتاجه أمرا الإعداد والفحص، وسكربتا النسخ الاحتياطي: <https://nodejs.org/en/download>.

## 4. تنزيل الملفات وإنشاء الأسرار

```sh
git clone https://github.com/malik7mb7/home-server-starter.git
cd home-server-starter
node bin/home-server.mjs init --bind-ip 100.101.102.103 --server-name home.tail1234.ts.net
```

ينشئ الأمر `init` الملفين `.env` و`secrets/restic_password` بقيم عشوائية، ولا يطبع إلا أسماء الملفات. ويصلح أيضاً عنوان IPv6 من Tailscale (`tailscale ip -6`)، ويكتبه `init` بين قوسين معقوفين. بعد ذلك:

- عدّل `.env`: حدّد المجلدات (`CADDY_DIR` و`SYNC_DIR` و`UPLOAD_LOCATION` و`DB_DATA_LOCATION`)، و`PUID` و`PGID` (من الأمرين `id -u` و`id -g`)، و`TZ`، ومستودعَي النسخ الاحتياطي.
- **انسخ محتوى `secrets/restic_password` إلى مدير كلمات المرور، أو اكتبه على ورقة واحفظها في مكان آمن.** من دونه لا يستطيع أحد قراءة النسخ الاحتياطية، ولا أنت.

### إنشاء المجلدات

لا ينشئ Docker مجلدات البيانات. فإذا لم يكن القرص مربوطاً لم تبدأ الخدمة، بدلاً من أن تملأ مجلداً فارغاً على قرص النظام. أنشئها مرة واحدة بالمسارات الموجودة في `.env`:

```sh
sudo install -d -m 700 -o 10443 -g 10443 /srv/home-server/caddy/data /srv/home-server/caddy/config
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/home-server/syncthing
sudo install -d /srv/home-server/photos /srv/home-server/postgres
```

## 5. الفحص قبل تشغيل أي شيء

```sh
node bin/home-server.mjs check
```

أصلح كل سطر يبدأ بـ `ERROR`. أما التحذيرات عن نسخ احتياطية لم تُنفَّذ بعد فتزول بعد الخطوة 8. والمتغيرات المعرّفة في الطرفية (shell) تتقدّم على `.env`، كما في Compose، ويخبرك الفاحص بذلك عند حدوثه. ويمكن لـ Compose أن يفحص الملفات أيضاً: `docker compose config --quiet`.

وإذا أضفت ملف `compose.override.yaml` خاصاً بك، فالفاحص يقرؤه أيضاً كما يفعل `docker compose`. لكنه لا يتتبّع `include:` ولا `extends:`؛ ولهما افحص الناتج المدمج: `docker compose config --no-interpolate > resolved.yaml`، ثم `node bin/home-server.mjs check --file resolved.yaml`.

## 6. تشغيل الخدمات

```sh
docker compose up -d                       # Caddy وSyncthing
docker compose --profile photos up -d      # إضافة Immich
docker compose ps                          # يجب أن تصبح كل خدمة "healthy"
```

ومن دون profile الصور (`photos`) لا يعرض `https://<server-name>` شيئاً بعد، أما Syncthing فعلى المنفذ 8443. ويجب تثبيت Tailscale حتى لتجربة أولى على `127.0.0.1`، لأن Caddy يربط مجلده `/var/run/tailscale`.

وتقع قاعدة بيانات Immich وRedis على شبكة داخلية: لا طريق لهما إلى الإنترنت، ولا يصل إليهما إلا خادم Immich.

## 7. الاستخدام الأول

### Syncthing

لا يمكن الوصول إلى واجهته في البداية: فهي لا تستمع إلا داخل حاويتها، كي لا يستخدمها أحد قبل تعيين كلمة مرور لها. عيّن اسم مستخدم وكلمة مرور من سطر الأوامر:

```sh
./scripts/syncthing-password.sh YOUR-NAME
```

يطلب السكربت كلمة المرور دون إظهارها (12 حرفاً على الأقل)، ثم يوقف Syncthing، ويكتب اسم المستخدم وبصمة (hash) كلمة المرور في إعدادات Syncthing بالأمر `syncthing generate`، ثم يشغّله من جديد. ولا تظهر كلمة المرور في أي سطر أوامر ولا في أي سجل.

ثم اجعل الواجهة متاحة عبر Caddy: في `.env` احذف علامة `#` قبل `SYNCTHING_GUI_ADDRESS=0.0.0.0:8384`، ونفّذ `docker compose up -d syncthing`. افتح `https://<server-name>:8443` وسجّل الدخول. ولتغيير كلمة المرور لاحقاً، شغّل السكربت مرة أخرى.

ثم أبقِ Syncthing داخل شبكتك في Tailscale. في **Actions > Settings > Connections** أوقف:

- **Global Discovery**: يعلن عن الخادم لخوادم الاكتشاف العامة.
- **Local Discovery**: يعلن عن الخادم في الشبكة المحلية.
- **Enable Relaying**: يمرّر البيانات عبر خوادم ترحيل عامة إذا تعذّر الاتصال المباشر.
- **Enable NAT traversal**: يطلب من الراوتر فتح منفذ.

ومن دون الاكتشاف تتعرّف الأجهزة على بعضها بالعنوان. على كل جهاز من أجهزتك أضف الخادم بالعنوان `tcp://100.101.102.103:22000` (عنوان خادمك في Tailscale)، وعلى الخادم أضف كل جهاز بعنوانه في Tailscale.

### Immich

افتح `https://<server-name>` وأنشئ حساب المدير. وفي تطبيق الهاتف أدخل العنوان نفسه عنواناً للخادم.

## 8. النسخ الاحتياطي: قاعدة 3-2-1

تنص قاعدة 3-2-1 على الاحتفاظ بـ **ثلاث** نسخ من بياناتك، على **نوعين** من وسائط التخزين، تكون **واحدة** منها في مكان آخر. وهنا: البيانات على الخادم، ومستودع restic على قرص ثانٍ (`BACKUP_REPO_LOCAL`)، ونسخة في مكان آخر (`BACKUP_REPO_OFFSITE`).

### قرص النسخ الاحتياطي

1. اربط قرص النسخ الاحتياطي، مثلاً على `/mnt/backup-disk`، واجعله يُربط تلقائياً عند الإقلاع.
2. والقرص مربوط، ضع عليه علامة وأنشئ مجلد المستودع:

   ```sh
   sudo touch /mnt/backup-disk/.home-server-backup-disk
   sudo mkdir /mnt/backup-disk/restic
   ```

   يجب أن يكون `BACKUP_REPO_LOCAL` مجلداً داخل القرص، وهو هنا `/mnt/backup-disk/restic`. وقبل كل نسخة يتحقق `scripts/backup.sh` من وجود ملف العلامة. فإذا لم يكن القرص مربوطاً غاب الملف، ولم يُنسخ شيء.

ويتوقف النسخ أيضاً إذا كان أحد مجلدات المصدر (`SYNC_DIR` و`UPLOAD_LOCATION`) غائباً أو فارغاً، لأن ذلك يعني في الغالب أن قرصاً غير مربوط. وإذا كنت لا تستخدم Immich فسيبقى مجلده فارغاً؛ فاسمح بذلك مرة واحدة بالأمر `sudo touch /srv/home-server/photos/.home-server-empty-ok`.

### النسخة الخارجية: إضافة فقط

أفضل نسخة خارجية هي التي يستطيع هذا الخادم الإضافة إليها ولا يستطيع الحذف منها. فإذا سيطر شخص أو برنامج على الخادم لم يستطع حذف النسخ القديمة أيضاً.

على حاسوب ثانٍ في مكان آخر، ضمن شبكتك في Tailscale أيضاً، شغّل rest-server من restic ([restic rest-server](https://github.com/restic/rest-server)) مع الخيار `--append-only` وملف كلمات مرور (htpasswd). ثم:

1. اجعل `BACKUP_REPO_OFFSITE` في `.env` مثل `rest:http://100.64.0.20:8000/home`، بعنوان ذلك الحاسوب في Tailscale. يمر الاتصال داخل Tailscale الذي يشفّره، ويشفّر restic البيانات أيضاً.
2. ضع اسم المستخدم وكلمة المرور الخاصين بـ rest-server في `secrets/offsite.env`:

   ```sh
   RESTIC_REST_USERNAME=home
   RESTIC_REST_PASSWORD=the-password-from-htpasswd
   ```

   ثم نفّذ `chmod 600 secrets/offsite.env`.

لا يحذف `backup.sh` أي لقطة من المستودع الخارجي أبداً. احذف القديمة على الحاسوب الخارجي نفسه، بوصول مباشر إلى مجلده، مثلاً كل بضعة أشهر:

```sh
restic -r /path/to/rest-server/data/home forget --host home-server --keep-daily 7 --keep-weekly 5 --keep-monthly 12 --prune
```

وخيار جيد آخر: حاوية تخزين متوافقة مع S3 مع قفل الكائنات (object lock). أما مستودعات `sftp:` فلا تعمل بهذا الإعداد: إذ لا يوجد في حاوية restic مفتاح SSH ولا ملف `known_hosts`.

### النسخة الأولى والجدولة

1. نفّذ أول نسخة احتياطية بصلاحيات المدير. ينشئ الخيار `--init` المستودعات، وترفض المرات اللاحقة إنشاء مستودع، فلا يُظنّ القرص غير المربوط قرصاً جديداً:

   ```sh
   sudo ./scripts/backup.sh --init
   ```

2. جدوِلها. يكتب Immich نسخة من قاعدة بياناته كل ليلة الساعة 02:00 في `UPLOAD_LOCATION/backups`، لذا اجعل النسخ الاحتياطي بعدها. في جدول مهام المدير (`sudo crontab -e`):

   ```cron
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   0 3 * * * /path/to/home-server-starter/scripts/backup.sh >> /path/to/home-server-starter/state/backup.log 2>&1
   0 5 1 * * /path/to/home-server-starter/scripts/restore-test.sh >> /path/to/home-server-starter/state/restore-test.log 2>&1
   ```

يبدأ cron المهام بمتغير PATH قصير (غالباً `/usr/bin:/bin` فقط)، لذا يلزم سطر `PATH=`. تحقّق من أنه يتضمن مجلد الأمر `command -v node`؛ فإن كان node في مكان آخر (مثل nvm)، فأضف مجلده، أو اكتب `NODE=/full/path/to/node` في أعلى جدول المهام. وإذا لم يُعثر على node، يتوقف السكربتان فوراً ويذكران السبب.

وتنفّذ كل نسخة `restic check` قبل حذف اللقطات القديمة، فيحتفظ المستودع التالف بكل ما فيه.

## 9. اختبار الاستعادة، لا النسخ وحده

النسخة الاحتياطية التي لا يمكن استعادتها ليست نسخة احتياطية. ويثبت `scripts/restore-test.sh` أن الاستعادة ممكنة. فلكل مستودع:

1. يقرأ 5% من البيانات المخزّنة ويتحقق منها (`restic check --read-data-subset=5%`).
2. يستعيد ملف الاختبار (canary) من آخر لقطة ويقارنه بالأصل. ويكتب `backup.sh` ملف اختبار عشوائياً جديداً قبل كل نسخة.
3. لكل مجلد مصدر، يقارن عدد الملفات في اللقطة بالعدد الذي أحصاه `backup.sh`، ثم يستعيد ملفاً واحداً ويتحقق من حجمه.

ولا يسجّل التاريخ إلا إذا نجحت كل الخطوات. ويحذّر `home-server check` إذا لم ينجح أي اختبار استعادة خلال 35 يوماً.

### التمرين السنوي

مرة في السنة، استعد كل شيء على قرص آخر أو حاسوب احتياطي، ولا تستعد أبداً على قرص البيانات في الخادم:

1. اعرف المساحة التي تحتاجها الاستعادة الكاملة: `sudo docker compose --profile backup run --rm backup stats latest --mode restore-size`.
2. اربط قرصاً فيه مساحة كافية، مثلاً على `/mnt/drill`، واستعد إليه. يبقي الربط المؤقت الاستعادة بعيداً عن مجلد المشروع:

   ```sh
   sudo docker compose --profile backup run --rm -v /mnt/drill:/drill backup restore latest --target /drill
   ```

3. ثبّت هذا المشروع على الحاسوب الاحتياطي، وضع مجلد `photos` المستعاد في مكان `UPLOAD_LOCATION`، وشغّل Immich، ثم اختر **Restore from backup** في شاشة الترحيب. يعرض Immich نسخ قاعدة بياناته من مجلد `backups`.
4. افتح بعض الصور وبعض الملفات المتزامنة، ثم احذف نسخة التمرين.

## 10. التحديثات

1. انسخ احتياطياً أولاً.
2. اقرأ ملاحظات إصدار الخدمة، ولا سيما Immich.
3. غيّر رقم الإصدار الدقيق (في `compose.yaml`، أو `IMMICH_VERSION` في `.env`).
4. نفّذ `node bin/home-server.mjs check`، ثم `docker compose pull` و`docker compose up -d`.

## الوصول من بعيد دون فتح منافذ

يصل Tailscale أجهزتك ببعضها مباشرة دون تحويل منافذ. لا تحوّل أي منفذ في الراوتر إلى هذا الخادم.

وإذا فضّلت WireGuard المجرّد (<https://www.wireguard.com/quickstart/>)، فعليك تحويل منفذ UDP واحد في الراوتر إلى خادم WireGuard، ثم جعل `BIND_IP` عنوان الخادم في WireGuard. ويعدّ الفاحص عنوان الشبكة المنزلية تحذيراً، والعنوان العام خطأ.

## عند حدوث مشكلة

| المشكلة | ما العمل |
|---|---|
| رسالة `cannot assign requested address` عند التشغيل | Tailscale غير متصل بعد. نفّذ `sudo tailscale up`، ثم `docker compose up -d` مرة أخرى. وانظر "تشغيل Docker بعد Tailscale" أعلاه. |
| رسالة `bind source path does not exist` | أحد مجلدات البيانات غير موجود، أو قرصه غير مربوط. اربط القرص أو أنشئ المجلد (الخطوة 4). |
| المتصفح يقول إن الشهادة غير صحيحة | يجب أن يكون `SERVER_NAME` اسم `.ts.net` الكامل، وأن يكون HTTPS مفعّلاً في لوحة Tailscale، وأن يكون `TS_PERMIT_CERT_UID=10443` معرّفاً. |
| `docker compose ps` يعرض `unhealthy` | يبيّن `docker compose logs <service>` السبب. |
| النسخ الاحتياطي يقول إن القرص غير مربوط | اربط قرص النسخ الاحتياطي. وفي الإعداد الأول أنشئ ملف العلامة (الخطوة 8). |
| فشل اختبار الاستعادة | لا تتجاهله. نفّذ `sudo ./scripts/backup.sh` ثم الاختبار مرة أخرى. وإذا استمر الفشل فافحص القرص و`state/backup.log`. |

</div>
