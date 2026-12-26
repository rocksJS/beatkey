# BeatKey — материалы для Chrome Web Store

Готовые тексты и ссылки для заполнения карточки расширения в
[Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
Поля dashboard — на английском, поэтому обоснования разрешений даны на английском; описание можно
вставить на русском (язык карточки — русский), английский вариант — на будущее.

## 1. Пакет

- Файл для загрузки: `docs/download/beatkey-1.0.0.zip` (он же `beatkey-dist/beatkey-1.0.0.zip`).
- `manifest.json` лежит в корне архива; внутри только рабочие файлы расширения и иконки.
- Версия: `1.0.0`, `minimum_chrome_version`: `116`.
- Разрешения: `activeTab`, `scripting`, `tabCapture`, `offscreen`, `storage`. `host_permissions` отсутствуют.
- Поле `key` из манифеста удалено (использовалось только для локальных автотестов).

## 2. Store listing

- **Item name** (из манифеста, не редактируется): `BeatKey — тональность видео`
- **Summary** (из манифеста): `Тональность и Camelot-код бита с YouTube, из файла или с сайта. Нажмите на иконку — BeatKey послушает вкладку и покажет ключ.` (125 символов)
- **Category**: Tools (Инструменты) — ближайшая подходящая; альтернатива: Productivity.
- **Language**: Russian (ru).
- **Homepage URL**: `https://rocksjs.github.io/beatkey/`
- **Support URL**: `https://github.com/rocksJS/beatkey/issues`
- **Privacy policy URL**: `https://rocksjs.github.io/beatkey/privacy.html`

### Detailed description (RU)

```text
BeatKey определяет тональность бита, который играет в активной вкладке браузера. Откройте ролик на YouTube, Shorts или YouTube Music, локальный аудио- или видеофайл либо любой сайт с музыкой, нажмите на иконку BeatKey — и через пару секунд увидите ключ, Camelot-код и уверенность.

Ничего не нужно загружать на серверы: звук обрабатывается локально в браузере.

ЧТО ПОКАЗЫВАЕТ BEATKEY
• Тональность крупно: например, E minor, ниже — «ми минор».
• Код Camelot: например, 9A — удобно для сведения и подбора совместимых треков.
• Уверенность оценки и две ближайшие альтернативы — если бит крутится вокруг относительного мажора или минора.
• Спектр нот: какие из 12 нот звучат сильнее всего прямо сейчас.
• Строй записи (A4): если трек настроен не на 440 Гц, это учитывается при определении ключа.
• Кнопка «Копировать» копирует строку вида «E minor (9A)».

ГДЕ РАБОТАЕТ
• YouTube: обычные видео, Shorts, YouTube Music, трансляции.
• Локальные аудио- и видеофайлы, открытые в браузере (нужно один раз включить «Разрешить доступ к файлам»).
• Другие сайты с аудио и видео.

УДОБНО НА YOUTUBE
• Рекламные вставки не анализируются: BeatKey ставит анализ на паузу и автоматически продолжает после рекламы.
• При переходе к следующему ролику результат обновляется автоматически.
• Если видео на паузе или звук выключен, BeatKey подскажет это.
• Последний проверенный результат сохраняется и показывается, когда на странице пока нет звука.

ПРИВАТНОСТЬ
• Звук не покидает браузер: нет серверов, аккаунтов, аналитики и телеметрии.
• Нет постоянного доступа к сайтам: доступ выдаётся только на активную вкладку после нажатия на иконку.
• Захват останавливается при закрытии окна BeatKey.
• Исходный код открыт: https://github.com/rocksJS/beatkey

СОВЕТЫ
• Первая оценка появляется через 1–2 секунды и помечается как предварительная. Устойчивый результат обычно формируется за 5–10 секунд прослушивания.
• Если ключ кажется спорным, посмотрите «Похожие тональности» и послушайте основной грув 8–15 секунд, затем нажмите «Заново».

Требования: Chrome или Edge 116+.
```

### Detailed description (EN, для будущей английской локали)

```text
BeatKey detects the musical key of the beat playing in the active browser tab. Open a video on YouTube, Shorts or YouTube Music, a local audio/video file, or any site with music, click the BeatKey icon — and in a couple of seconds you will see the key, its Camelot code and how confident the estimate is.

Nothing is uploaded: the audio is analysed locally in your browser.

WHAT BEATKEY SHOWS
• The key, e.g. E minor, with the tonic and mode.
• The Camelot code, e.g. 9A, handy for harmonic mixing and finding compatible tracks.
• Confidence and two closest alternatives (useful when a loop is ambiguous between relative keys).
• A 12-note spectrum showing which notes are sounding right now.
• Tuning (A4 reference): off-standard tuning is detected and taken into account.
• A Copy button that copies a line like "E minor (9A)".

WHERE IT WORKS
• YouTube: regular videos, Shorts, YouTube Music, live streams.
• Local audio and video files opened in the browser (enable "Allow access to file URLs" once).
• Other websites with audio or video.

NICE ON YOUTUBE
• Ads are not analysed: BeatKey pauses and resumes automatically when the video starts.
• Moving to the next video updates the result automatically.
• If the video is paused or muted, BeatKey tells you.
• The last verified result is kept and shown while a page has no sound yet.

PRIVACY
• Audio never leaves your browser: no servers, accounts, analytics or telemetry.
• No persistent site access: access is granted to the active tab only after you click the icon.
• Capture stops when the BeatKey popup is closed.
• Source code: https://github.com/rocksJS/beatkey

TIPS
• The first estimate appears in 1–2 seconds and is marked as preliminary. A stable result usually forms after 5–10 seconds of listening.
• If a key looks ambiguous, check "Similar keys" and listen to the main groove for 8–15 seconds, then press "Restart".

Requires Chrome or Edge 116+.
```

### Graphic assets

| Поле | Файл | Размер |
| --- | --- | --- |
| Store icon | `icons/icon128.png` | 128×128 |
| Screenshot 1 | `docs/store/screenshot-1-hero.png` | 1280×800 |
| Screenshot 2 | `docs/store/screenshot-2-steps.png` | 1280×800 |
| Screenshot 3 | `docs/store/screenshot-3-features.png` | 1280×800 |
| Small promo tile | `docs/store/promo-small-440x280.png` | 440×280 |
| Marquee promo tile | `docs/store/promo-marquee-1400x560.png` | 1400×560 |

## 3. Privacy practices

### Single purpose description

```text
BeatKey determines the musical key (tonic and major/minor mode) and Camelot code of the audio playing in the active browser tab and displays the result, along with confidence, closest alternative keys, a 12-note spectrum and tuning, to the user.
```

### Permissions justification

**activeTab**

```text
Access to the active tab is granted only after the user clicks the BeatKey toolbar icon. The extension reads the tab's URL and title to label the result and cache it per video; it has no persistent access to any website (no host permissions).
```

**scripting**

```text
After the user clicks the extension icon, a small self-contained function is executed in the active tab to read the playback state of the page's media element (playing, paused, muted) and whether YouTube is showing an ad or interstitial. This is used only to show accurate hints in the popup and to pause/resume analysis around ads.
```

**tabCapture**

```text
Captures the audio stream of the active tab so it can be analysed locally in the browser (Web Audio + AudioWorklet) to detect the musical key. The audio is never sent anywhere; the captured stream is also routed back to the speakers so playback continues normally.
```

**offscreen**

```text
A hidden offscreen document is required to run the Web Audio API (AudioContext, AudioWorklet) that processes the captured tab audio. Service workers cannot create an AudioContext, so an offscreen document is the only supported way to analyse audio in Manifest V3.
```

**storage**

```text
Stores analysis results locally: chrome.storage.session keeps per-video results for the current browser session, and chrome.storage.local keeps the single last fully verified result (key, confidence, spectrum, page title/URL, timestamp) so it can be shown when the popup is reopened or the page has no sound. No data leaves the device.
```

### Data usage

- Chrome Web Store requires disclosing user-data handling even when it happens locally on the device. BeatKey processes the active tab's audio, playback state and page title/URL locally, so select **Website content** («Содержимое сайтов») only. Do not select any other category: no personal data, health, financial, authentication, personal communications, location, web history, or user activity data is collected; nothing is transmitted off the device.
- The extension does not sell or transfer user data to third parties, does not use or transfer data for purposes unrelated to its single purpose, and does not use or transfer data to determine creditworthiness or for lending purposes. Tick all three Limited Use certifications.
- Remote code: **No, I am not using remote code.** All code is bundled in the package.
- Privacy policy URL: `https://rocksjs.github.io/beatkey/privacy.html` (includes the Limited Use disclosure).

### Test instructions

Not required: no login or special setup is needed. Reviewer steps:

```text
1. Open any music video on YouTube (or open a local audio file in the browser).
2. Click the BeatKey toolbar icon and wait 5–10 seconds: the popup shows the key (e.g. "E minor"), Camelot code, confidence, a note spectrum and two alternative keys.
3. Click "Копировать" to copy the result, or "Заново" to restart analysis.
```

## 4. Distribution

- Visibility: **Public**
- Regions: all regions (or select Russia + CIS + worldwide)
- Pricing: **Free** (no in-app purchases in version 1.0.0)
- Deferred publishing: optional (по желанию — можно опубликовать вручную после одобрения)
- Physical address: **не требуется** для бесплатного расширения без покупок (понадобится позже для Pro с внешней оплатой)

## 5. Чек-лист отправки

1. [ ] Developer Dashboard → **Account**: заполнить Publisher name, подтвердить контактный e-mail.
2. [ ] **Items → Add new item** → загрузить `beatkey-1.0.0.zip`.
3. [ ] **Store listing**: вставить описание, выбрать категорию Tools, язык Russian, загрузить 3 скриншота, иконку 128×128, small promo tile (и marquee при желании), указать Homepage URL и Support URL.
4. [ ] **Privacy practices**: вставить Single purpose, обоснования для 5 разрешений, отметить «Содержимое сайтов» (Website content — локальная обработка звука и заголовка/адреса вкладки), три галочки Limited Use, вставить Privacy policy URL.
5. [ ] **Distribution**: Public, все регионы, бесплатно.
6. [ ] **Submit for review**.
7. [ ] После одобрения: скопировать ссылку на страницу в Chrome Web Store и заменить блок `STORE_LINKS_START`…`STORE_LINKS_END` в `docs/index.html` на кнопку установки из магазина.
