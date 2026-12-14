// ═══════════════════════════════════════════════════════════════
//  SWITCHREADER — parallel-text lesson reader
// ═══════════════════════════════════════════════════════════════

const APP_BUILD = "2026-12-14e";   // shown at the bottom of Settings: tells you which build is running
let offlineStatusEl = null;        // the small "Offline ready" line under it

// Some browsers have no text-to-speech at all. Remember that, and give the
// rest of the code a harmless stand-in so the app still loads and reads.
const speechSupported = "speechSynthesis" in window &&
                        typeof SpeechSynthesisUtterance !== "undefined";
if (!("speechSynthesis" in window)) {
    window.speechSynthesis = {
        speaking: false,
        pending: false,
        speak() {},
        cancel() {},
        getVoices() { return []; },
        addEventListener() {}
    };
}

const languageNames = {
    "en-GB": "English",
    "en-US": "English (US)",
    "es-ES": "Spanish",
    "it-IT": "Italian",
    "ru-RU": "Russian",
    "ja-JP": "Japanese",
    "fr-FR": "French",
    "pt-PT": "Portuguese (European)",
    "pt-BR": "Portuguese (Brazilian)"
};

// ═══════════════════════════════════════════════════════════════
//  LIBRARY STATE
// ═══════════════════════════════════════════════════════════════

let library = [];              // array of lesson objects
let currentLessonId = null;    // string or null
let currentBook = null;        // { id, l2Code, l2Name, l1Code, l1Name } while a lesson is open

let readingUnits = [];         // raw units of the currently open lesson
let pages = [];                // paginated pages of the currently open lesson
let displayMode = 2;
let currentPage = 0;
let lastPaginatedWidth = 0;    // text-box size the pages were last built for
let lastPaginatedHeight = 0;
let lastPageKey = "";           // which page (at which size) was drawn last
let lastRenderMode = -1;        // which language/blank mode was drawn last
let heldReadingPoint = null;    // "where you were" in the language you just left
let scrollByMode = {};          // used when "follow my place" is off: each language's own scroll
let lastRenderSentence = -1;
let pendingScrollTarget = null; // where a smooth scroll is heading, if one is in progress
let pendingScrollTimer = null;

// "Read and copy": a quiet reading screen with no speech, where text can be copied.
let readCopyOn = false;
let copyPickedUnit = null;       // the row last tapped on that screen
let copyPickedParagraph = 0;     // which line of the screen was tapped

// "Shuffle": reading the rows in a random order, for this visit only
let shuffleOn = false;
let shuffleRun = null;        // the setup of the Shuffle / Repeat that is running (null when none is)
let fullUnits = null;         // the whole lesson's rows, kept safe while it runs

function loadLibrary() {
    const raw = localStorage.getItem("switchreader-library");
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        console.error("Library parse error, discarding:", e);
        return [];
    }
}

function saveLibrary() {
    try {
        localStorage.setItem("switchreader-library", JSON.stringify(library));
        return true;
    } catch (e) {
        console.error("Could not save library:", e);
        return false;
    }
}

function seedLibraryIfEmpty() {
    if (localStorage.getItem("switchreader-librarySeeded") === "true") return;
    localStorage.setItem("switchreader-librarySeeded", "true");
    if (library.length > 0) return;

    library.push({
        id: "les_sample",
        title: "The Dark Room",
        l2Code: "es-ES",
        l2Name: "Spanish",
        l1Code: "en-GB",
        l1Name: "English",
        units: [
            { l2: ["La puerta estaba abierta.", "Entró lentamente en la habitación."],
              l1: ["The door was open.", "He slowly entered the room."] },
            { l2: ["La habitación estaba completamente a oscuras.", "No podía ver nada."],
              l1: ["The room was completely dark.", "He couldn't see anything."] },
            { l2: ["De repente, oyó un ruido detrás de él.", "Se volvió rápidamente."],
              l1: ["Suddenly, he heard a noise behind him.", "He turned around quickly."] },
            { l2: ["No había nadie allí.", "Pero la puerta se había cerrado."],
              l1: ["There was nobody there.", "But the door had closed."] }
        ],
        position: { page: 0, sentence: 0, mode: 1 },
        createdAt: Date.now()
    });
    saveLibrary();
}

// Your place is stored as "sentence number N of the lesson" (counting
// L2 sentences from the very start), not as a page number. Page numbers
// change when the font size or screen shape changes; sentence numbers don't.
// It lives in its own tiny entry so saving it never rewrites the whole library.
function positionKey(lessonId) {
    return "switchreader-pos-" + lessonId;
}

// The last page of every lesson is an "end card" (buttons for what to do
// next). It holds no sentences. These helpers tell it apart from real pages.
function makeEndPage(totalSentences) {
    return { l2: [], l1: [], l3: [], isEnd: true,
             startUnitIndex: readingUnits.length, endUnitIndex: readingUnits.length,
             startSentence: totalSentences };
}

function realPageCount() {
    return pages.length > 0 && pages[pages.length - 1].isEnd ? pages.length - 1 : pages.length;
}

// The lesson-wide number of the sentence you are on right now.
function currentGlobalSentence() {
    const page = pages[currentPage];
    if (!page || typeof page.startSentence !== "number") return 0;
    if (page.isEnd) return Math.max(0, page.startSentence - 1);   // on the end card: the last sentence
    const within = Math.max(0, Math.min(currentSentenceIndex, page.l2.length - 1));
    return page.startSentence + within;
}

// Turn a lesson-wide sentence number back into a page and a sentence on it,
// using the pages as they are laid out right now.
function locateGlobalSentence(globalSentence) {
    const realPages = realPageCount();
    if (realPages === 0) return { page: 0, sentence: 0 };
    let pageIndex = 0;
    for (let i = 0; i < realPages; i++) {
        if (pages[i].startSentence <= globalSentence) pageIndex = i;
        else break;
    }
    const page = pages[pageIndex];
    const within = Math.max(0, Math.min(globalSentence - page.startSentence,
                                        page.l2.length - 1));
    return { page: pageIndex, sentence: within };
}

function loadSavedPosition(lesson) {
    try {
        const raw = localStorage.getItem(positionKey(lesson.id));
        if (raw) {
            const saved = JSON.parse(raw);
            if (saved && typeof saved.sentence === "number") {
                return {
                    sentence: Math.max(0, Math.floor(saved.sentence)),
                    mode: [0, 1, 2].includes(saved.mode) ? saved.mode : 2
                };
            }
        }
    } catch (e) {
        console.error("Could not read saved position:", e);
    }

    // Older versions saved a page number inside the lesson. Use it once, but only if it records
    // real progress: every lesson carries a start position of page 0, which is not "a place".
    const old = lesson.position;
    if (old && ((old.page || 0) > 0 || (old.sentence || 0) > 0) && realPageCount() > 0) {
        const pageIndex = Math.max(0, Math.min(old.page || 0, realPageCount() - 1));
        const page = pages[pageIndex];
        const within = Math.max(0, Math.min(old.sentence || 0, page.l2.length - 1));
        return {
            sentence: page.startSentence + within,
            mode: [0, 1, 2].includes(old.mode) ? old.mode : 2
        };
    }

    return { sentence: 0, mode: 1 };         // a lesson you have not started opens on L1 (the question, in a quiz)
}

function saveCurrentPosition() {
    if (!currentLessonId || pages.length === 0 || shuffleOn || searchPeek) return;   // shuffled reading, or looking at a search result, never changes your real place
    try {
        const existing = readLessonPosition(currentLessonId);
        localStorage.setItem(positionKey(currentLessonId), JSON.stringify({
            v: 2,
            sentence: currentGlobalSentence(),
            mode: displayMode,
            at: Date.now(),                                    // when you last read it
            finished: !!(existing && existing.finished) || !!pages[currentPage]?.isEnd
        }));
    } catch (e) {
        console.error("Could not save position:", e);
    }
}

let savePositionTimeout = null;
function saveCurrentPositionSoon() {
    if (savePositionTimeout) clearTimeout(savePositionTimeout);
    savePositionTimeout = setTimeout(saveCurrentPosition, 800);
}

// ═══════════════════════════════════════════════════════════════
//  DOM REFERENCES
// ═══════════════════════════════════════════════════════════════

const homeScreen = document.getElementById("home-screen");
const readerScreen = document.getElementById("reader-screen");
const reviewScreen = document.getElementById("review-screen");
const reviewPanel = document.getElementById("review-panel");
const messagePanel = document.getElementById("message-panel");
const libraryList = document.getElementById("library-list");
const addLessonButton = document.getElementById("add-lesson-button");

const homeSettingsToggle = document.getElementById("home-settings-toggle");
const homeButton = document.getElementById("home-button");
const settingsToggle = document.getElementById("settings-toggle");
const settingsPanel = document.getElementById("settings-panel");

const importPanel = document.getElementById("import-panel");
const importClose = document.getElementById("import-close");
const importTitleInput = document.getElementById("import-title");
const importFileInput = document.getElementById("excel-file");
// The real file input is hidden, so let Enter/Space on the "Choose file" label open it.
document.querySelector(".file-picker-label").addEventListener("keydown", function(event) {
    if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        importFileInput.click();
    }
});
const importConfirmButton = document.getElementById("import-confirm-button");
const fileNameDisplay = document.getElementById("file-name-display");
const l2LanguageSelect = document.getElementById("l2-language");
const l1LanguageSelect = document.getElementById("l1-language");
const importTypeSelect = document.getElementById("import-type");

const readingAreaSection = document.querySelector(".reading-area");
const readingArea = document.getElementById("reading-text");
const modeLabel = document.getElementById("mode-label");
const pageNumber = document.getElementById("page-number");
const scrollUpButton = document.getElementById("scroll-up");
const scrollDownButton = document.getElementById("scroll-down");
const gotoPanel = document.getElementById("goto-panel");
const languagesPanel = document.getElementById("languages-panel");
const colourPanel = document.getElementById("colour-panel");
const repeatPanel = document.getElementById("repeat-panel");
const searchPanel = document.getElementById("search-panel");
let searchPeek = null;     // { back, hit } while you are looking at a search result
const languagesList = document.getElementById("languages-list");
const addLessonLabel = document.getElementById("add-lesson-label");
const lessonMenuPanel = document.getElementById("lesson-menu-panel");
const lessonNameInput = document.getElementById("lesson-name-input");

const ttsButton = document.getElementById("tts-toggle");
const ttsIcon = document.getElementById("tts-toggle-icon");
const copyStateLabel = document.getElementById("copy-state-label");
const copyBar = document.getElementById("copy-bar");
const copyBarStatus = document.getElementById("copy-bar-status");
const copyShareButton = document.getElementById("copy-share");
const copyPileButton = document.getElementById("copy-pile");
const copyRemoveButton = document.getElementById("copy-remove");
const ttsSpeedSlider = document.getElementById("tts-speed");
const ttsSpeedValue = document.getElementById("tts-speed-value");
const ttsSpeedL1Slider = document.getElementById("tts-speed-l1");
const ttsSpeedL1Value = document.getElementById("tts-speed-l1-value");
const ttsVoiceSelect = document.getElementById("tts-voice");
const ttsHighlightCheckbox = document.getElementById("tts-highlight");

// ═══════════════════════════════════════════════════════════════
//  SETTINGS — persistence
// ═══════════════════════════════════════════════════════════════

const fontSizeSlider = document.getElementById("font-size");
const fontSizeValue = document.getElementById("font-size-value");
const lineSpacingSlider = document.getElementById("line-spacing");
const lineSpacingValue = document.getElementById("line-spacing-value");

// Re-flow the pages after a short pause, so dragging a slider doesn't
// rebuild every page on every tiny movement.
let relayoutTimer = null;
function relayoutSoon() {
    clearTimeout(relayoutTimer);
    relayoutTimer = setTimeout(function() {
        if (readerScreen.hidden) return;
        paginateReadingUnits();
        displayPage();
    }, 150);
}

// ── Speech speed, font size and line spacing ──────────────────
// Normally these three are the same for every language. With the switch
// "Remember separate settings for each language" turned on, they are saved
// under the language of the lesson that is open (its L2) instead.

let ttsSpeed = 1.0;          // L2 speed: can be remembered per language
let ttsSpeedL1 = 1.0;        // L1 speed: one setting for every lesson
const LANG_SETTINGS_KEY = "switchreader-lang-settings";
const perLanguageCheckbox = document.getElementById("per-language-settings");
const settingsLanguageNote = document.getElementById("settings-language-note");
let perLanguageSettings = localStorage.getItem("perLanguageSettings") === "true";
perLanguageCheckbox.checked = perLanguageSettings;

function loadLanguageSettings() {
    try { return JSON.parse(localStorage.getItem(LANG_SETTINGS_KEY) || "{}") || {}; }
    catch (e) { return {}; }
}

function saveLanguageSettings(all) {
    try { localStorage.setItem(LANG_SETTINGS_KEY, JSON.stringify(all)); } catch (e) {}
}

// The language these three settings currently belong to (none = the shared set)
function editingLanguage() {
    return perLanguageSettings && currentBook ? currentBook.l2Code : null;
}

// The shared set (also the starting point for any language you haven't changed yet)
function sharedValues() {
    const font = parseFloat(localStorage.getItem("switchreader-font-size"));
    const spacing = parseFloat(localStorage.getItem("switchreader-line-spacing"));
    const speed = parseFloat(localStorage.getItem("ttsSpeed"));
    return {
        fontSize: isNaN(font) ? 22 : font,
        lineSpacing: isNaN(spacing) ? 150 : spacing,
        speed: isNaN(speed) ? 1.0 : speed
    };
}

// Show a value: move the slider, update its label, and apply it to the text/speech
function showFontSize(size) {
    fontSizeSlider.value = size;
    readingArea.style.fontSize = size + "px";
    fontSizeValue.textContent = size + "px";
}

function showLineSpacing(value) {
    lineSpacingSlider.value = value;
    const spacing = value / 100;
    readingArea.style.lineHeight = spacing;
    lineSpacingValue.textContent = spacing.toFixed(2);
}

function showSpeed(value) {
    ttsSpeed = value;
    ttsSpeedSlider.value = value;
    ttsSpeedValue.textContent = value.toFixed(1) + "×";
}

// The L1 speed is shared by every lesson (it is not part of the per-language set).
function showSpeedL1(value) {
    ttsSpeedL1 = value;
    ttsSpeedL1Slider.value = value;
    ttsSpeedL1Value.textContent = value.toFixed(1) + "×";
}

function loadSpeedL1() {
    const stored = parseFloat(localStorage.getItem("ttsSpeedL1"));
    if (!isNaN(stored)) return stored;
    // First time with two sliders: start from the speed you already had, and keep it.
    let start = sharedValues().speed;
    if (perLanguageSettings) {
        const saved = Object.values(loadLanguageSettings()).find(function(v) { return v && typeof v.speed === "number"; });
        if (saved) start = saved.speed;
    }
    try { localStorage.setItem("ttsSpeedL1", start); } catch (e) {}
    return start;
}

// Load the right set of values for whatever is open right now.
function applyLanguageSettings(relayout) {
    const values = sharedValues();
    const lang = editingLanguage();
    const mine = lang ? (loadLanguageSettings()[lang] || {}) : {};
    showFontSize(mine.fontSize ?? values.fontSize);
    showLineSpacing(mine.lineSpacing ?? values.lineSpacing);
    showSpeed(mine.speed ?? values.speed);
    if (relayout && !readerScreen.hidden) relayoutSoon();
}

// Save the three sliders where they belong (this language, or the shared set).
function saveSliderValues() {
    const values = {
        fontSize: parseFloat(fontSizeSlider.value),
        lineSpacing: parseFloat(lineSpacingSlider.value),
        speed: parseFloat(ttsSpeedSlider.value)
    };
    const lang = editingLanguage();
    if (lang) {
        const all = loadLanguageSettings();
        all[lang] = values;
        saveLanguageSettings(all);
    } else {
        localStorage.setItem("switchreader-font-size", values.fontSize);
        localStorage.setItem("switchreader-line-spacing", values.lineSpacing);
        localStorage.setItem("ttsSpeed", values.speed);
    }
}

// With the switch on, the sliders belong to a language, so they are locked
// on the home screen where no language is open. The voice is always tied
// to a language, so it is locked there either way.
function updateSettingsAvailability() {
    const lessonOpen = !!currentBook;
    const slidersLocked = perLanguageSettings && !lessonOpen;
    [fontSizeSlider, lineSpacingSlider, ttsSpeedSlider].forEach(function(slider) {
        slider.disabled = slidersLocked;
    });
    ttsVoiceSelect.disabled = !lessonOpen;

    let note = "";
    if (perLanguageSettings && lessonOpen) {
        note = "Settings for: " + currentBook.l2Name;
    } else if (slidersLocked) {
        note = "Open a lesson to change L2 speech speed, font size, line spacing and voice. " +
               "They are saved separately for each language.";
    } else if (!lessonOpen) {
        note = "Open a lesson to choose a reading voice.";
    }
    settingsLanguageNote.textContent = note;
    applyLessonPattern();                 // this lesson's own reading pattern, or the shared one
}

fontSizeSlider.addEventListener("input", function() {
    showFontSize(fontSizeSlider.value);
    saveSliderValues();
    if (!readerScreen.hidden) relayoutSoon();
});

lineSpacingSlider.addEventListener("input", function() {
    showLineSpacing(parseFloat(lineSpacingSlider.value));
    saveSliderValues();
    if (!readerScreen.hidden) relayoutSoon();
});

ttsSpeedSlider.addEventListener("input", function() {
    showSpeed(parseFloat(ttsSpeedSlider.value));
    saveSliderValues();
});

ttsSpeedL1Slider.addEventListener("input", function() {
    showSpeedL1(parseFloat(ttsSpeedL1Slider.value));
    try { localStorage.setItem("ttsSpeedL1", ttsSpeedL1Slider.value); } catch (e) {}
});

perLanguageCheckbox.addEventListener("change", function() {
    perLanguageSettings = perLanguageCheckbox.checked;
    localStorage.setItem("perLanguageSettings", perLanguageSettings);
    applyLanguageSettings(true);
    updateSettingsAvailability();
});

// Initialise the style immediately on load
applyLanguageSettings(false);
showSpeedL1(loadSpeedL1());

// Highlight
let ttsHighlightEnabled = localStorage.getItem("ttsHighlightEnabled") !== "false";
ttsHighlightCheckbox.checked = ttsHighlightEnabled;
ttsHighlightCheckbox.addEventListener("change", function() {
    ttsHighlightEnabled = ttsHighlightCheckbox.checked;
    localStorage.setItem("ttsHighlightEnabled", ttsHighlightEnabled);
    if (!readerScreen.hidden) displayPage();
});

// Japanese particle colouring: off until the user switches it on.
// The finder itself (highlightJapanese) is just below.
const japaneseHighlightCheckbox = document.getElementById("japanese-highlight");
let japaneseHighlightEnabled = localStorage.getItem("japaneseHighlight") === "true";
japaneseHighlightCheckbox.checked = japaneseHighlightEnabled;
japaneseHighlightCheckbox.addEventListener("change", function() {
    japaneseHighlightEnabled = japaneseHighlightCheckbox.checked;
    localStorage.setItem("japaneseHighlight", japaneseHighlightEnabled);
    if (!readerScreen.hidden) displayPage();
});

// ── Japanese particle colouring ───────────────────────────────────
// When the switch in Settings is on, Japanese text is shown with は, が and を
// coloured (amber, blue, green) and, only in cells that hold more than one
// sentence, the sentence-end marks (。！？) in yellow. This changes how the
// text LOOKS only: the text that is spoken is never touched.
//
// Written as: the finder looks at one cell of text and returns it as HTML
// with small coloured tags around the characters to colour.
//
// Words that only look as if they contain a particle (は, が). Kept in
// plain hiragana. Add more here whenever you meet one that gets coloured
// wrongly. Words that START with は are only matched at the start of a cell
// or after punctuation or a space, because otherwise a real は in front of
// the next word would be hidden (私はこの本 would match はこ).
const JA_NOT_PARTICLE_WORDS = [
    // が inside a word
    "かがみ", "ちがう", "ちがい", "ひがし", "がっこう", "がんばる", "すがた",
    "まがる", "さがす", "かがく", "けんがく", "がめん", "おがむ", "とがめる",
    "ひらがな",
    // words starting with は, or containing は
    "はがき", "はこ", "はし", "はな", "はる", "はち", "はやい", "はじめる",
    "はかる", "はたらく", "はさみ", "おはよう", "はは", "はば"
];

// Characters after which a new word can start (for the は words above).
const JA_WORD_START_CHARS = "、。，．！？!?「『（(【［〔〈《・…―—";

// Sentence-end marks, and the closing quotes/brackets that may follow them.
const JA_END_MARKS = "。．！？!?";
const JA_CLOSERS = "」』）)】］〕〉》”’\"'";

// A が followed by one of these endings is the end of a verb or adjective
// (上がる, 広がります, 怖がらない, ほしがって), not a particle.
const JA_GA_VERB_ENDING = /^(る|っ|りま|りた|り$|り[、。，,\s]|らな|られ|らせ|れば|れる|れた|ろう)/;

function highlightJapanese(text) {
    const n = text.length;
    const hidden = new Array(n).fill(false);      // characters that must stay white

    // 1. Mark the characters of the "not a particle" words.
    JA_NOT_PARTICLE_WORDS.forEach(function(word) {
        const startsWithHa = word.charAt(0) === "は";
        let at = text.indexOf(word);
        while (at !== -1) {
            const before = at === 0 ? "" : text.charAt(at - 1);
            const startsAWord = at === 0 || JA_WORD_START_CHARS.includes(before) || /\s/.test(before);
            if (!startsWithHa || startsAWord) {
                for (let k = 0; k < word.length; k++) hidden[at + k] = true;
            }
            at = text.indexOf(word, at + 1);
        }
    });

    // 2. Sentence ends. Only coloured when something follows the first mark,
    //    meaning the cell holds more than one sentence.
    const endMark = new Array(n).fill(false);
    const groups = [];
    let moreThanOne = false;
    let i = 0;
    while (i < n) {
        if (JA_END_MARKS.includes(text.charAt(i))) {
            let j = i;
            while (j < n && JA_END_MARKS.includes(text.charAt(j))) j++;     // ！？ together
            let k = j;
            while (k < n && JA_CLOSERS.includes(text.charAt(k))) k++;       // skip 」 etc.
            if (/\S/.test(text.slice(k))) moreThanOne = true;
            groups.push([i, j]);
            i = j;
        } else {
            i++;
        }
    }
    if (moreThanOne) {
        groups.forEach(function(g) {
            for (let m = g[0]; m < g[1]; m++) endMark[m] = true;
        });
    }

    // 3. Go through the text, wrapping what should be coloured.
    let html = "";
    for (let p = 0; p < n; p++) {
        const ch = text.charAt(p);
        let cls = "";
        if (endMark[p]) {
            cls = "hl-end";
        } else if (!hidden[p]) {
            if (ch === "を") {
                cls = "hl-wo";
            } else if (ch === "は") {
                if (text.charAt(p - 1) !== "に") cls = "hl-ha";      // には stays white
            } else if (ch === "が") {
                const next = text.charAt(p + 1);
                const commaAfter = next === "、" || next === "，" || next === ",";   // が、 stays white
                if (!commaAfter && !JA_GA_VERB_ENDING.test(text.slice(p + 1))) cls = "hl-ga";
            }
        }
        html += cls ? '<span class="' + cls + '">' + escapeHtml(ch) + "</span>" : escapeHtml(ch);
    }
    return html;
}


// Third view: Russian in italics. Off until the user switches it on.
// For lessons whose second language (L2) is Russian, the third view shows a
// copy of the Russian text in italics, in place of the third spreadsheet
// column (which is ignored while this is on). Other languages are not affected.
const russianItalicsCheckbox = document.getElementById("russian-italics");
let russianItalicsEnabled = localStorage.getItem("russianItalics") === "true";
russianItalicsCheckbox.checked = russianItalicsEnabled;
russianItalicsCheckbox.addEventListener("change", function() {
    russianItalicsEnabled = russianItalicsCheckbox.checked;
    localStorage.setItem("russianItalics", russianItalicsEnabled);
    if (!readerScreen.hidden) {
        paginateReadingUnits();          // column C may have appeared or gone, so refit the pages
        displayPage();
    }
});

// Colour Russian letters: off until the user switches it on. The switch opens
// a small list where each group can be turned on or off. All groups start on.
// The colouring function itself (highlightRussian) is just below.
const russianColourCheckbox = document.getElementById("russian-colour");
const russianColourOptions = document.getElementById("russian-colour-options");
const russianFriendsCheckbox = document.getElementById("russian-colour-friends");
const russianFalseCheckbox = document.getElementById("russian-colour-false");
const russianShiftingCheckbox = document.getElementById("russian-colour-shifting");
const russianSignsCheckbox = document.getElementById("russian-colour-signs");
const russianESelect = document.getElementById("russian-colour-e");
function savedRussianFlag(key, fallback) {
    const saved = localStorage.getItem(key);
    return saved === null ? fallback : saved === "true";
}
let russianColourEnabled = savedRussianFlag("russianColour", false);
let russianColourFriends = savedRussianFlag("russianColourFriends", true);
let russianColourFalse = savedRussianFlag("russianColourFalse", true);
let russianColourShifting = savedRussianFlag("russianColourShifting", true);
let russianColourSigns = savedRussianFlag("russianColourSigns", true);
// Е starts in the "shifting vowels" group. (An earlier build saved Е as a friend
// under the key "russianColourE"; that old copy is dropped so everyone starts
// from the new default. The user can still move Е with the dropdown.)
localStorage.removeItem("russianColourE");
let russianColourE = ["friend", "false", "shifting", "none"].includes(localStorage.getItem("russianColourEGroup"))
    ? localStorage.getItem("russianColourEGroup") : "shifting";
russianColourCheckbox.checked = russianColourEnabled;
russianColourOptions.hidden = !russianColourEnabled;
russianFriendsCheckbox.checked = russianColourFriends;
russianFalseCheckbox.checked = russianColourFalse;
russianShiftingCheckbox.checked = russianColourShifting;
russianSignsCheckbox.checked = russianColourSigns;
russianESelect.value = russianColourE;
function russianColourChanged() {
    russianColourEnabled = russianColourCheckbox.checked;
    russianColourFriends = russianFriendsCheckbox.checked;
    russianColourFalse = russianFalseCheckbox.checked;
    russianColourShifting = russianShiftingCheckbox.checked;
    russianColourSigns = russianSignsCheckbox.checked;
    russianColourE = russianESelect.value;
    localStorage.setItem("russianColour", russianColourEnabled);
    localStorage.setItem("russianColourFriends", russianColourFriends);
    localStorage.setItem("russianColourFalse", russianColourFalse);
    localStorage.setItem("russianColourShifting", russianColourShifting);
    localStorage.setItem("russianColourSigns", russianColourSigns);
    localStorage.setItem("russianColourEGroup", russianColourE);
    russianColourOptions.hidden = !russianColourEnabled;
    if (!readerScreen.hidden) displayPage();
}
[russianColourCheckbox, russianFriendsCheckbox, russianFalseCheckbox, russianShiftingCheckbox, russianSignsCheckbox, russianESelect]
    .forEach(function(control) { control.addEventListener("change", russianColourChanged); });

// Italic focus: in the Russian italic third view only, colour just the letters that change shape in
// italics (the others stay white) and leave the usual Russian colours out of that view. Off to start with.
// The big changes (amber) are г д и й т; the slight ones (violet) are л п. Both groups start on.
const russianItalicFocusCheckbox = document.getElementById("russian-italic-focus");
const russianItalicFocusOptions = document.getElementById("russian-italic-focus-options");
const russianItalicBigCheckbox = document.getElementById("russian-italic-big");
const russianItalicSmallCheckbox = document.getElementById("russian-italic-small");
const russianItalicUprightCheckbox = document.getElementById("russian-italic-upright");
let russianItalicFocus = savedRussianFlag("russianItalicFocus", false);
let russianItalicBig = savedRussianFlag("russianItalicBig", true);
let russianItalicSmall = savedRussianFlag("russianItalicSmall", true);
let russianItalicUpright = savedRussianFlag("russianItalicUpright", false);   // also colour only these letters in the normal (upright) Russian views
russianItalicFocusCheckbox.checked = russianItalicFocus;
russianItalicBigCheckbox.checked = russianItalicBig;
russianItalicSmallCheckbox.checked = russianItalicSmall;
russianItalicUprightCheckbox.checked = russianItalicUpright;
russianItalicFocusOptions.hidden = !russianItalicFocus;
function russianItalicFocusChanged() {
    russianItalicFocus = russianItalicFocusCheckbox.checked;
    russianItalicBig = russianItalicBigCheckbox.checked;
    russianItalicSmall = russianItalicSmallCheckbox.checked;
    russianItalicUpright = russianItalicUprightCheckbox.checked;
    localStorage.setItem("russianItalicUpright", russianItalicUpright);
    localStorage.setItem("russianItalicFocus", russianItalicFocus);
    localStorage.setItem("russianItalicBig", russianItalicBig);
    localStorage.setItem("russianItalicSmall", russianItalicSmall);
    russianItalicFocusOptions.hidden = !russianItalicFocus;
    if (!readerScreen.hidden) displayPage();
}
[russianItalicFocusCheckbox, russianItalicBigCheckbox, russianItalicSmallCheckbox, russianItalicUprightCheckbox]
    .forEach(function(control) { control.addEventListener("change", russianItalicFocusChanged); });

// ── Russian letter colouring ──────────────────────────────────────
// When "Colour Russian letters" is on in Settings, Russian text is shown with
// the letters that look like English ones picked out by colour:
//   friends        look AND sound like English  (green)
//   false friends  look like English, sound different (amber)
//   shifting vowels О (and Е if chosen): the sound changes when the vowel
//                  is not stressed, О towards "а" (violet)
//   signs          the hard and soft signs (blue)
// Everything else stays white. This changes how the text LOOKS only; the
// spoken text is never touched. The colours themselves are in style.css.
const RU_FRIENDS = "АКМТакмт";
const RU_FALSE_FRIENDS = "ВНРСУХвнрсух";
const RU_SHIFTING = "Оо";
const RU_SIGNS = "ЪЬъь";
const RU_E = "Ее";                 // goes with whichever group the user picks in Settings

// In the italic third view some lowercase letters change shape and stop
// looking like their English twin (т turns into something like an m).
// Those are left white there.
const RU_CHANGED_IN_ITALICS = "т";

function russianGroup(ch, italicView) {
    if (RU_SIGNS.includes(ch)) return russianColourSigns ? "sg" : "";
    if (italicView && RU_CHANGED_IN_ITALICS.includes(ch)) return "";
    if (RU_FRIENDS.includes(ch)) return russianColourFriends ? "fr" : "";
    if (RU_FALSE_FRIENDS.includes(ch)) return russianColourFalse ? "ff" : "";
    if (RU_SHIFTING.includes(ch)) return russianColourShifting ? "sh" : "";
    if (RU_E.includes(ch)) {
        if (russianColourE === "friend") return russianColourFriends ? "fr" : "";
        if (russianColourE === "false") return russianColourFalse ? "ff" : "";
        if (russianColourE === "shifting") return russianColourShifting ? "sh" : "";
    }
    return "";
}

function highlightRussian(text, italicView) {
    let html = "";
    let run = "";
    let runClass = "";
    function flush() {
        if (!run) return;
        html += runClass ? '<span class="ru-' + runClass + '">' + escapeHtml(run) + "</span>" : escapeHtml(run);
        run = "";
    }
    for (let i = 0; i < text.length; i++) {
        const ch = text.charAt(i);
        const cls = russianGroup(ch, italicView);
        if (cls !== runClass) { flush(); runClass = cls; }     // same-colour letters share one tag
        run += ch;
    }
    flush();
    return html;
}


// Italic focus: only the letters whose shape changes in italics are coloured, the rest stay white.
// This replaces the usual Russian colours in that view. Capital letters do not change shape.
const RU_ITALIC_BIG = "гдийт";      // change a lot (amber)
const RU_ITALIC_SMALL = "лп";       // change only slightly (violet)
function highlightRussianItalicFocus(text) {
    let html = "";
    let run = "";
    let runClass = "";
    function flush() {
        if (!run) return;
        html += runClass ? '<span class="ru-' + runClass + '">' + escapeHtml(run) + "</span>" : escapeHtml(run);
        run = "";
    }
    for (let i = 0; i < text.length; i++) {
        const ch = text.charAt(i);
        const cls = (russianItalicBig && RU_ITALIC_BIG.includes(ch)) ? "ia"
                  : (russianItalicSmall && RU_ITALIC_SMALL.includes(ch)) ? "ip" : "";
        if (cls !== runClass) { flush(); runClass = cls; }
        run += ch;
    }
    flush();
    return html;
}

// ── Colour Spanish ────────────────────────────────────────────────
// Off until the user switches it on (Settings > View). The switch opens a small
// list where each group can be turned on or off. This changes how Spanish text
// LOOKS only; the spoken text is never touched. The colours are in style.css.
//   articles           el, los, un, unos, al, del (blue)   la, las, una, unas (red)
//   accented letters   á é í ó ú ü (violet)
//   feminine endings   -ción -sión -dad -tad -tud -umbre -eza -itis -sis -ez (red)
//   masculine endings  -aje -ismo (blue)
//   false friends      a short list of words that look like English but are not (amber)
//   que                the word que, whatever it means (teal)
//   por and para       underlined (por green, para orange); off to start with
// The app cannot tell one kind of word from another, so every rule is a plain word
// or ending test, and the lists of exceptions are kept short on purpose.
// ── Shared by the language colourings (Spanish, Italian) ───────────
// setupLanguageColour wires up one "Colour <language>" switch and its list of
// groups. name = the start of the page ids (spanish -> spanish-colour and
// spanish-colour-<group>); masterKey and each group's key = where the on/off
// choice is saved; each group's "on" = how it starts. It returns an object with
// .enabled (the master switch) and .on[group id] (each group), kept up to date.
function savedColourFlag(key, fallback) {
    const saved = localStorage.getItem(key);
    return saved === null ? fallback : saved === "true";
}
function setupLanguageColour(name, masterKey, groups) {
    const lang = {
        enabled: savedColourFlag(masterKey, false),
        on: {},
        groups: groups,
        masterKey: masterKey,
        master: document.getElementById(name + "-colour"),
        options: document.getElementById(name + "-colour-options")
    };
    function changed() {
        lang.enabled = lang.master.checked;
        localStorage.setItem(masterKey, lang.enabled);
        groups.forEach(function(group) {
            lang.on[group.id] = group.box.checked;
            localStorage.setItem(group.key, lang.on[group.id]);
        });
        lang.options.hidden = !lang.enabled;
        if (!readerScreen.hidden) displayPage();
    }
    groups.forEach(function(group) {
        group.box = document.getElementById(name + "-colour-" + group.id);
        lang.on[group.id] = savedColourFlag(group.key, group.on);
        group.box.checked = lang.on[group.id];
        group.box.addEventListener("change", changed);
    });
    lang.master.checked = lang.enabled;
    lang.options.hidden = !lang.enabled;
    lang.master.addEventListener("change", changed);
    return lang;
}

// Turns a word's letters into HTML. group[i] says which colour group letter i is in
// (an empty string = plain); neighbouring letters of the same group share one tag.
// prefix = "sp-" or "it-", so the colours are chosen in style.css (sp-m, it-f ...).
function colourLettersHtml(letters, group, prefix, under) {
    // under (optional) = a second list, one entry per letter, naming an underline class
    // to wrap that letter in (the French liaison mark); an empty string = no underline.
    let html = "";
    let i = 0;
    while (i < letters.length) {
        let j = i;
        while (j < letters.length && group[j] === group[i] && (!under || under[j] === under[i])) j++;
        const piece = escapeHtml(letters.slice(i, j).join(""));
        let part = group[i] ? '<span class="' + prefix + group[i] + '">' + piece + "</span>" : piece;
        if (under && under[i]) part = '<span class="' + prefix + under[i] + '">' + part + "</span>";
        html += part;
        i = j;
    }
    return html;
}

// ── Colour Spanish: the switches ──────────────────────────────────
// id = the group's name in the page (spanish-colour-<id>); key = where its on/off is saved.
const spanishColour = setupLanguageColour("spanish", "spanishColour", [
    { id: "articles",       key: "spanishColourArticles",       on: true  },
    { id: "demonstratives", key: "spanishColourDemonstratives", on: true  },
    { id: "accents",        key: "spanishColourAccents",        on: true  },
    { id: "feminine",       key: "spanishColourFeminine",       on: true  },
    { id: "masculine",      key: "spanishColourMasculine",      on: true  },
    { id: "falsefriends",   key: "spanishColourFalse",          on: true  },
    { id: "que",            key: "spanishColourQue",            on: true  },
    { id: "porpara",        key: "spanishColourPorPara",        on: false },
    { id: "stress",         key: "spanishColourStress",         on: false }
]);
const spanishOn = spanishColour.on;

const SP_ARTICLES_M = new Set(["el", "los", "un", "unos", "al", "del"]);
const SP_ARTICLES_F = new Set(["la", "las", "una", "unas"]);
// este / ese / aquel and their plurals (esto, eso, aquello are neuter, so they stay plain).
// The old accented spellings (éste, ése, aquél) are included.
const SP_DEMONSTRATIVES_M = new Set(["este", "ese", "aquel", "estos", "esos", "aquellos",
                                     "éste", "ése", "aquél", "éstos", "ésos", "aquéllos"]);
const SP_DEMONSTRATIVES_F = new Set(["esta", "esa", "aquella", "estas", "esas", "aquellas",
                                     "ésta", "ésa", "aquélla", "éstas", "ésas", "aquéllas"]);
// Feminine endings. Not a bare -a, because that would catch verbs and adjectives.
const SP_FEMININE_ENDINGS = ["ciones", "ción", "siones", "sión", "dades", "dad", "tades", "tad",
                             "tudes", "tud", "umbres", "umbre", "ezas", "eza", "itis"];
// Words in -sis are mostly feminine, but these are masculine (so they show blue).
const SP_SIS_MASCULINE = new Set(["análisis", "énfasis", "paréntesis", "oasis", "éxtasis"]);
const SP_MASCULINE_ENDINGS = ["ajes", "aje", "ismos", "ismo"];
const SP_NOT_MASCULINE = new Set(["mismo", "mismos"]);      // an adjective, not a noun in -ismo

// False friends: words that look like English but mean something different.
// The list is short on purpose (if in doubt, a word is left out). A * after a word
// means it also has a feminine form (abogado, abogada). Plurals are matched too.
// Verbs are left out, because a conjugated form (asistió) would not be coloured.
const SP_FALSE_FRIENDS_LIST = "abogado* actual actualmente advertencia arena arma asignatura bigote billón " +
    "bizarro* campo carpeta carta casualidad colegio comprensivo* costumbre crudo* decepción disgusto " +
    "dormitorio embarazada éxito eventualmente fábrica genial gracioso* gratuito* idioma ingenuidad " +
    "jubilado* largo* lectura librería noticia pariente preservativo propaganda reunión ropa sano* " +
    "sauce sensible suave suceso tópico últimamente vaso";
const SP_FALSE_FRIENDS = new Set();
SP_FALSE_FRIENDS_LIST.split(" ").forEach(function(entry) {
    const bothGenders = entry.endsWith("*");
    const w = bothGenders ? entry.slice(0, -1) : entry;
    let forms;
    if (bothGenders) { const stem = w.slice(0, -1); forms = [w, stem + "a", stem + "os", stem + "as"]; }
    else if (/mente$/.test(w)) forms = [w];
    else if (/ón$/.test(w)) forms = [w, w.slice(0, -2) + "ones"];
    else if (/[aeiouáéíóú]$/.test(w)) forms = [w, w + "s"];
    else forms = [w, w + "es"];
    forms.forEach(function(form) { SP_FALSE_FRIENDS.add(form); });
});

// ── The NOSE rule: which syllable is stressed in a word with no written accent ──
// Returns [start, end] of that syllable, or null (one syllable, a written accent, or all capitals).
// A word ending in a vowel, n or s is stressed on the last syllable but one; otherwise on the last.
function spanishStressSpan(word) {
    const w = word.toLowerCase();
    if (/[áéíóú]/.test(w) || (word.length > 1 && word === word.toUpperCase())) return null;
    const isVowel = function(i) {
        const c = w[i];
        if (c === "y") return !/[aeiouü]/.test(w[i + 1] || "");                       // soy, muy (but yo, ayer)
        if (c === "u" && (w[i - 1] === "q" && /[ei]/.test(w[i + 1] || "")
                       || w[i - 1] === "g" && /[ei]/.test(w[i + 1] || ""))) return false;   // queso, guitarra
        return /[aeiouü]/.test(c || "");
    };
    const nuclei = [];                                  // the vowel part of each syllable
    for (let i = 0; i < w.length; i++) {
        if (!isVowel(i)) continue;
        const last = nuclei[nuclei.length - 1];
        const together = last && last[1] === i && !(/[aeo]/.test(w[i - 1]) && /[aeo]/.test(w[i]));
        if (together) last[1] = i + 1; else nuclei.push([i, i + 1]);
    }
    if (nuclei.length < 2) return null;
    // Where each syllable starts: the consonant (or inseparable pair) just before its vowel
    const starts = nuclei.map(function(nucleus, k) {
        if (k === 0) return 0;
        const between = w.slice(nuclei[k - 1][1], nucleus[0]);
        const onset = !between ? 0 : /([pbfckg][lr]|[dt]r|ch|ll|rr|qu|gu)$/.test(between) ? 2 : 1;
        return nucleus[0] - onset;
    });
    // ...except that words like "robots" (consonant + s) are stressed at the end
    const penultimate = /([aeiou]|n|[aeiou]s)$/.test(w);
    const k = nuclei.length - (penultimate ? 2 : 1);
    return [starts[k], k + 1 < starts.length ? starts[k + 1] : w.length];
}

function spanishWordHtml(word) {
    const lower = word.toLowerCase();
    const letters = Array.from(word);
    const n = letters.length;
    const group = new Array(n).fill("");          // which colour group each letter is in
    const paint = function(from, to, name) { for (let i = from; i < to; i++) group[i] = name; };

    // Later steps paint over earlier ones: accents, then endings, then whole words
    // (articles, que, false friends). So a false friend is coloured all through, and
    // an ending keeps its own accent (the ó of -ción is red, not violet).
    if (spanishOn.accents) {
        letters.forEach(function(ch, i) { if (/[áéíóúü]/i.test(ch)) group[i] = "a"; });
    }
    if (spanishOn.feminine) {
        const ending = SP_FEMININE_ENDINGS.find(function(e) { return lower.endsWith(e) && n > e.length; });
        if (ending) paint(n - ending.length, n, "f");
        else if (lower.endsWith("sis") && n > 3) paint(n - 3, n, SP_SIS_MASCULINE.has(lower) ? "m" : "f");
        else if (n >= 5 && word.charAt(0) === word.charAt(0).toLowerCase()) {
            // -ez is only trusted in longer lowercase words (not Pérez, juez, pez)
            if (lower.endsWith("ez")) paint(n - 2, n, "f");
            else if (lower.endsWith("eces")) paint(n - 4, n, "f");
        }
    }
    if (spanishOn.masculine && !SP_NOT_MASCULINE.has(lower)) {
        const ending = SP_MASCULINE_ENDINGS.find(function(e) { return lower.endsWith(e) && n > e.length; });
        if (ending) paint(n - ending.length, n, "m");
    }
    if (spanishOn.articles) {
        if (SP_ARTICLES_M.has(lower)) paint(0, n, "m");
        else if (SP_ARTICLES_F.has(lower)) paint(0, n, "f");
    }
    if (spanishOn.demonstratives) {
        if (SP_DEMONSTRATIVES_M.has(lower)) paint(0, n, "m");
        else if (SP_DEMONSTRATIVES_F.has(lower)) paint(0, n, "f");
    }
    if (spanishOn.que && lower === "que") paint(0, n, "q");
    if (spanishOn.falsefriends && SP_FALSE_FRIENDS.has(lower)) paint(0, n, "b");

    const underline = (spanishOn.porpara && (lower === "por" || lower === "para")) ? lower : "";

    // The stress line is left off a word that already has its por / para line
    const stress = (spanishOn.stress && !underline) ? spanishStressSpan(word) : null;
    const under = stress && letters.map(function(ch, i) { return i >= stress[0] && i < stress[1] ? "stress" : ""; });

    const html = colourLettersHtml(letters, group, "sp-", under);
    return underline ? '<span class="sp-u sp-' + underline + '">' + html + "</span>" : html;
}

function highlightSpanish(text) {
    // Words are runs of letters (and any accent marks stuck to them); everything else
    // (spaces, punctuation, numbers) is passed through untouched.
    return text.normalize("NFC").split(/([\p{L}\p{M}]+)/u).map(function(piece, i) {
        return i % 2 ? spanishWordHtml(piece) : escapeHtml(piece);
    }).join("");
}


// ── Colour Italian ────────────────────────────────────────────────
// Off until the user switches it on (Settings > View); each group has its own switch.
// Like the Spanish colouring this changes how the text LOOKS only, and every rule is a
// plain word or ending test (the app cannot tell one kind of word from another).
//   articles         il, lo, i, gli, un, uno + del, nello, sui ... (blue)
//                    la, le, una, un' + della, alle, sulla ... (red)
//                    l', dell', all', dall', nell', sull' could be either (green)
//   possessives      mio, tuo, suo, nostro, vostro ... (blue)  mia, tua ... (red)
//   demonstratives   questo, quello, quel, quei, quegli ... (blue)  questa, quella ... (red)
//   accents          à è é ì ò ù (violet)
//   feminine endings -zione -sione -gione -tà -tù -tudine -ezza -anza -enza -trice (red)
//   masculine endings -ore -aggio -ismo -ame (blue)
//   false friends    a short list of words that look like English but are not (amber)
//   che              the word che (teal)
//   essere           a form of essere followed by a past participle: essere underlined
//                    (orange), the participle's last letter blue or red (sei andato / andata)
//   doubles          doubled consonants in grey (off to start with)
const italianColour = setupLanguageColour("italian", "italianColour", [
    { id: "articles",       key: "italianColourArticles",       on: true  },
    { id: "possessives",    key: "italianColourPossessives",    on: true  },
    { id: "demonstratives", key: "italianColourDemonstratives", on: true  },
    { id: "accents",        key: "italianColourAccents",        on: true  },
    { id: "feminine",       key: "italianColourFeminine",       on: true  },
    { id: "masculine",      key: "italianColourMasculine",      on: true  },
    { id: "falsefriends",   key: "italianColourFalse",          on: true  },
    { id: "che",            key: "italianColourChe",            on: true  },
    { id: "essere",         key: "italianColourEssere",         on: true  },
    { id: "doubles",        key: "italianColourDoubles",        on: false }
]);
const italianOn = italianColour.on;

// Whole words: word -> [switch it belongs to, colour]. Forms with an apostrophe are
// stored with both the straight and the curly apostrophe.
const IT_WORDS = {};
function itAdd(group, colour, words) {
    words.split(" ").forEach(function(w) {
        IT_WORDS[w] = [group, colour];
        IT_WORDS[w.replace(/'/g, "\u2019")] = [group, colour];
    });
}
itAdd("articles", "m", "il lo i gli un uno del dello dei degli al allo ai agli dal dallo dai dagli nel nello nei negli sul sullo sui sugli col coi");
itAdd("articles", "f", "la le una un' della delle alla alle dalla dalle nella nelle sulla sulle");
itAdd("articles", "e", "l' dell' all' dall' nell' sull'");          // either gender: the form does not say
itAdd("possessives", "m", "mio tuo suo nostro vostro miei tuoi suoi nostri vostri");
itAdd("possessives", "f", "mia tua sua nostra vostra mie tue sue nostre vostre");   // loro never changes, so it is left plain
itAdd("demonstratives", "m", "questo questi quello quelli quel quei quegli");
itAdd("demonstratives", "f", "questa queste quella quelle");
itAdd("demonstratives", "e", "quest' quell'");

// Feminine endings. Not a bare -a, because that would catch verbs and adjectives.
const IT_FEMININE_ENDINGS = ["zioni", "zione", "sioni", "sione", "gioni", "gione", "tudini", "tudine",
                             "ezze", "ezza", "anze", "anza", "enze", "enza", "trici", "trice", "tà", "tù"];
const IT_NOT_FEMININE = new Set(["senza", "avanza", "pranza", "firenze"]);
// Masculine endings. The comparatives in -iore (migliore, maggiore, superiore) are
// adjectives, so they are left out (fiore is a noun); so are the few exceptions below.
const IT_MASCULINE_ENDINGS = ["ore", "ori", "aggio", "ismo", "ismi", "ame"];
const IT_NOT_MASCULINE = new Set(["muore", "minore", "minori"]);

// False friends (the list is short on purpose: if in doubt, a word is left out). A *
// means the word also has a feminine form. Plurals are matched too. Verbs are left out.
const IT_FALSE_FRIENDS_LIST = "attualmente attitudine caldo* camera comodità corto* estate fattoria " +
    "libreria parente preservativo riunione simpatico*";
const IT_FALSE_FRIENDS = new Set();
IT_FALSE_FRIENDS_LIST.split(" ").forEach(function(entry) {
    const bothGenders = entry.endsWith("*");
    const w = bothGenders ? entry.slice(0, -1) : entry;
    const stem = w.slice(0, -1);
    let forms;
    if (bothGenders) forms = [w, stem + "a", stem + "i", stem + "e"];
    else if (/(à|mente)$/.test(w)) forms = [w];
    else if (/o$/.test(w)) forms = [w, stem + "i"];
    else if (/a$/.test(w)) forms = [w, stem + "e"];
    else forms = [w, stem + "i"];
    forms.forEach(function(form) { IT_FALSE_FRIENDS.add(form); });
});

// A form of essere, then (maybe one small adverb, then) a past participle.
const IT_ESSERE = new Set(("sono sei è siamo siete ero eri era eravamo eravate erano sarò sarai sarà saremo sarete saranno " +
    "sarei saresti sarebbe saremmo sareste sarebbero sia siano siate fossi fosse fossimo foste fossero " +
    "fui fosti fu fummo furono").split(" "));
const IT_ADVERBS = new Set("già mai appena ancora sempre anche ormai poi".split(" "));
const IT_IRREGULAR_PARTICIPLES = new Set("morto morta morti morte rimasto rimasta rimasti rimaste sceso scesa scesi scese successo successa".split(" "));
function italianIsParticiple(c) {
    return (c.length >= 5 && /(at|ut|it)[oaie]$/.test(c)) || IT_IRREGULAR_PARTICIPLES.has(c);
}

function italianWordHtml(word, isAux, isParticiple) {
    const lower = word.toLowerCase();
    const letters = Array.from(word);
    const low = Array.from(lower);
    const n = letters.length;
    const elided = /['\u2019]$/.test(word);            // l', dell', un' ... the apostrophe is part of the word
    const nc = elided ? n - 1 : n;                      // the letters before the apostrophe
    const core = elided ? lower.slice(0, -1) : lower;
    const group = new Array(n).fill("");
    const paint = function(from, to, name) { for (let i = from; i < to; i++) group[i] = name; };

    // Later steps paint over earlier ones, so a whole word beats an ending, and an
    // ending beats an accent (the à of -tà is red, not violet).
    if (italianOn.accents) {
        letters.forEach(function(ch, i) { if (/[àèéìíòóùú]/i.test(ch)) group[i] = "a"; });
    }
    if (!elided && italianOn.feminine && !IT_NOT_FEMININE.has(core)) {
        const ending = IT_FEMININE_ENDINGS.find(function(e) { return core.endsWith(e) && nc > e.length; });
        if (ending) paint(nc - ending.length, nc, "f");
    }
    if (!elided && italianOn.masculine && !IT_NOT_MASCULINE.has(core)
            && !(/iore$|iori$/.test(core) && !/^fior[ei]$/.test(core))) {
        const ending = IT_MASCULINE_ENDINGS.find(function(e) {
            return core.endsWith(e) && nc > e.length && (e !== "ame" || nc >= 5);
        });
        if (ending) paint(nc - ending.length, nc, "m");
    }
    if (isParticiple && italianOn.essere) paint(n - 1, n, /[oi]$/.test(lower) ? "m" : "f");
    const known = IT_WORDS[lower];
    if (known && italianOn[known[0]]) paint(0, n, known[1]);
    if (italianOn.che && lower === "che") paint(0, n, "q");
    if (italianOn.falsefriends && !elided && IT_FALSE_FRIENDS.has(core)) paint(0, n, "b");
    if (italianOn.doubles) {
        // doubled consonants in grey, but only where the letters have no other colour
        for (let i = 1; i < nc; i++) {
            if (low[i] === low[i - 1] && /[bcdfglmnprstvz]/.test(low[i]) && !group[i] && !group[i - 1]) {
                group[i] = group[i - 1] = "g";
            }
        }
    }
    const html = colourLettersHtml(letters, group, "it-");
    return isAux && italianOn.essere ? '<span class="it-u">' + html + "</span>" : html;
}

function highlightItalian(text) {
    // Words are runs of letters, with a closing apostrophe kept on (l', dell', un').
    const parts = text.normalize("NFC").split(/([\p{L}\p{M}]+['\u2019]?)/u);
    const wordAt = [];                       // positions in parts that hold words
    for (let i = 1; i < parts.length; i += 2) wordAt.push(i);
    const coreOf = function(s) { return s.toLowerCase().replace(/['\u2019]$/, ""); };
    const aux = {};
    const participle = {};
    // Pair each essere form with the participle that follows it (only spaces between,
    // so nothing is paired across a comma or a full stop).
    wordAt.forEach(function(pos, k) {
        if (!IT_ESSERE.has(coreOf(parts[pos]))) return;
        for (let j = k + 1; j < wordAt.length; j++) {
            if (!/^\s+$/.test(parts[wordAt[j] - 1])) return;
            const next = coreOf(parts[wordAt[j]]);
            if (italianIsParticiple(next)) { aux[pos] = true; participle[wordAt[j]] = true; return; }
            if (!IT_ADVERBS.has(next)) return;
        }
    });
    return parts.map(function(piece, i) {
        return i % 2 ? italianWordHtml(piece, aux[i], participle[i]) : escapeHtml(piece);
    }).join("");
}


// ── Colour Portuguese ─────────────────────────────────────────────
// Off until the user switches it on (Settings > Language colouring); each group has its own
// switch. Like Spanish and Italian this changes how the text LOOKS only, and every rule is a
// plain word or ending test. It works for European and Brazilian Portuguese alike.
//   articles        um, uns, dois / os (blue)   uma, umas, duas / as (red)
//                   o and a only where the app can be sure (see portugueseContext)
//   contractions    do, no, ao, pelo, num, dum ... (blue)  da, na, à, pela, numa, duma ... (red)
//   possessives     meu, teu, seu, nosso, vosso ... (blue)  minha, tua, sua, nossa ... (red)
//   demonstratives  este, esse, aquele + deste, neste, naquele, àquele ... (blue / red)
//   accents         á à â ã é ê í ó ô õ ú ü (violet)
//   feminine endings -ção -são -dade -tude -agem -eza -ez -ência -ância -triz (red)
//   masculine endings -ismo -ário -ório (blue)
//   false friends   a short list of words that look like English but are not (amber)
//   que             the word que (teal)
const portugueseColour = setupLanguageColour("portuguese", "portugueseColour", [
    { id: "articles",       key: "portugueseColourArticles",       on: true },
    { id: "contractions",   key: "portugueseColourContractions",   on: true },
    { id: "possessives",    key: "portugueseColourPossessives",    on: true },
    { id: "demonstratives", key: "portugueseColourDemonstratives", on: true },
    { id: "accents",        key: "portugueseColourAccents",        on: true },
    { id: "feminine",       key: "portugueseColourFeminine",       on: true },
    { id: "masculine",      key: "portugueseColourMasculine",      on: true },
    { id: "falsefriends",   key: "portugueseColourFalse",          on: true },
    { id: "que",            key: "portugueseColourQue",            on: true }
]);
const portugueseOn = portugueseColour.on;

// Whole words: word -> [switch it belongs to, colour].
const PT_WORDS = {};
function ptAdd(group, colour, words) {
    words.split(" ").forEach(function(w) { PT_WORDS[w] = [group, colour]; });
}
ptAdd("articles", "m", "um uns dois os");
ptAdd("articles", "f", "uma umas duas as");
// nos is left out on purpose: it can also mean "us".
ptAdd("contractions", "m", "do dos no ao aos pelo pelos num nuns dum duns");
ptAdd("contractions", "f", "da das na nas à às pela pelas numa numas duma dumas");
ptAdd("possessives", "m", "meu teu seu nosso vosso meus teus seus nossos vossos");
ptAdd("possessives", "f", "minha tua sua nossa vossa minhas tuas suas nossas vossas");
// isto, isso and aquilo are neuter, so they stay plain. deste and desse can also be verb forms of dar.
ptAdd("demonstratives", "m", "este esse aquele estes esses aqueles deste desse daquele destes desses daqueles neste nesse naquele nestes nesses naqueles àquele àqueles");
ptAdd("demonstratives", "f", "esta essa aquela estas essas aquelas desta dessa daquela destas dessas daquelas nesta nessa naquela nestas nessas naquelas àquela àquelas");

// Feminine endings. Not a bare -a, because that would catch verbs and adjectives.
const PT_FEMININE_ENDINGS = ["ções", "ção", "sões", "são", "dades", "dade", "tudes", "tude", "agens", "agem",
                             "ezas", "eza", "ências", "ência", "âncias", "ância", "trizes", "triz"];
// Words that only look like these (coração is masculine; personagem and selvagem are not
// plain feminine nouns; reza and preza are often verbs; reagem is a verb).
const PT_NOT_FEMININE = new Set(["coração", "corações", "personagem", "personagens", "selvagem", "selvagens",
                                 "reza", "preza", "reagem", "xadrez", "xadrezes"]);
const PT_MASCULINE_ENDINGS = ["ismos", "ismo", "ários", "ário", "órios", "ório"];

// False friends (the list is short on purpose: if in doubt, a word is left out). A * means the
// word also has a feminine form. Plurals are matched too. Both spellings of atual/actual are listed.
const PT_FALSE_FRIENDS_LIST = "advertência atual actual atualmente actualmente compreensivo* decepção êxito gripe " +
    "idioma lanche livraria oficina parente pasta preservativo";
const PT_FALSE_FRIENDS = new Set();
PT_FALSE_FRIENDS_LIST.split(" ").forEach(function(entry) {
    const bothGenders = entry.endsWith("*");
    const w = bothGenders ? entry.slice(0, -1) : entry;
    let forms;
    if (bothGenders) { const stem = w.slice(0, -1); forms = [w, stem + "a", stem + "os", stem + "as"]; }
    else if (/mente$/.test(w)) forms = [w];
    else if (/ção$/.test(w)) forms = [w, w.slice(0, -3) + "ções"];
    else if (/al$/.test(w)) forms = [w, w.slice(0, -2) + "ais"];
    else if (/[aeiouáéíóúâêôãõ]$/.test(w)) forms = [w, w + "s"];
    else forms = [w, w + "es"];
    forms.forEach(function(form) { PT_FALSE_FRIENDS.add(form); });
});

// o and a are coloured only where the app can be sure they are articles: at the start of
// a sentence (or after a colon, a quote, a dash, a bracket), or right after one of these words.
// Elsewhere a may be a preposition and o/a may be pronouns, so they stay plain. Straight
// after a hyphen (vi-o, dá-lo) they are pronouns, so nothing is coloured there.
const PT_SAFE_BEFORE = new Set(("com para sem sobre entre até contra durante desde perante após e ou mas como de em " +
    "é são era eram será serão").split(" "));
function portugueseContext(parts, pos) {
    const sep = parts[pos - 1];
    const afterHyphen = /[-\u2010\u2011]$/.test(sep);
    let safe = false;
    if (!afterHyphen) {
        if (pos === 1) safe = true;
        else if (/[.!?:;\u2026\n"\u201c\u00ab(\[\u2014\u2013]\s*$/.test(sep)) safe = true;
        else if (/^\s+$/.test(sep) && PT_SAFE_BEFORE.has(parts[pos - 2].toLowerCase())) safe = true;
    }
    return { afterHyphen: afterHyphen, safe: safe };
}

function portugueseWordHtml(word, ctx) {
    const lower = word.toLowerCase();
    const letters = Array.from(word);
    const n = letters.length;
    const group = new Array(n).fill("");
    const paint = function(from, to, name) { for (let i = from; i < to; i++) group[i] = name; };

    // Later steps paint over earlier ones: accents, then endings, then whole words.
    if (portugueseOn.accents) {
        letters.forEach(function(ch, i) { if (/[áàâãéêíóôõúü]/i.test(ch)) group[i] = "a"; });
    }
    if (portugueseOn.feminine && !PT_NOT_FEMININE.has(lower)) {
        const ending = PT_FEMININE_ENDINGS.find(function(e) { return lower.endsWith(e) && n > e.length; });
        if (ending) paint(n - ending.length, n, "f");
        else if (n >= 5 && word.charAt(0) === word.charAt(0).toLowerCase() && /ez(es)?$/.test(lower)) {
            paint(n - (lower.endsWith("es") ? 4 : 2), n, "f");      // rapidez, vezes (not Pérez-type names)
        }
    }
    if (portugueseOn.masculine) {
        const ending = PT_MASCULINE_ENDINGS.find(function(e) { return lower.endsWith(e) && n > e.length; });
        if (ending) paint(n - ending.length, n, "m");
    }
    const known = PT_WORDS[lower];
    if (known && portugueseOn[known[0]] && !ctx.afterHyphen) paint(0, n, known[1]);
    if (portugueseOn.articles && ctx.safe && (lower === "o" || lower === "a")) paint(0, n, lower === "o" ? "m" : "f");
    if (portugueseOn.que && lower === "que") paint(0, n, "q");
    if (portugueseOn.falsefriends && PT_FALSE_FRIENDS.has(lower)) paint(0, n, "b");
    return colourLettersHtml(letters, group, "pt-");
}

function highlightPortuguese(text) {
    const parts = text.normalize("NFC").split(/([\p{L}\p{M}]+)/u);
    return parts.map(function(piece, i) {
        return i % 2 ? portugueseWordHtml(piece, portugueseContext(parts, i)) : escapeHtml(piece);
    }).join("");
}

// ── Colour French ─────────────────────────────────────────────────
// Off until the user switches it on (Settings > Language colouring); each group has its own
// switch. Like the other languages this changes how the text LOOKS only, and every rule is a
// plain word or ending test. French plurals (les, des, aux, mes, ces ...) never show gender,
// so they are green: "this form does not say".
//   articles        le, un, du, au (blue)  la, une (red)  les, des, aux, l' (green)
//   possessives     mon, ton, son (blue)  ma, ta, sa (red)  mes, notre, leur ... (green)
//   demonstratives  ce, cet (blue)  cette (red)  ces (green)
//   accents         é è ê ë à â î ï ô û ù ü ÿ (violet)
//   feminine endings -tion -sion -esse -euse -trice -aison (red)
//   masculine endings -age -isme -eau (blue)
//   false friends   a short list of words that look like English but are not (amber)
//   que             que and qu' (teal)
//   etre            a form of être followed by a past participle: être underlined (orange),
//                   the participle's ending blue (é, és) or red (ée, ées)
//   silent          silent final letters and silent h in grey (off to start with)
//   liaison         the letter that links to the next word is underlined (off to start with)
const frenchColour = setupLanguageColour("french", "frenchColour", [
    { id: "articles",       key: "frenchColourArticles",       on: true  },
    { id: "possessives",    key: "frenchColourPossessives",    on: true  },
    { id: "demonstratives", key: "frenchColourDemonstratives", on: true  },
    { id: "accents",        key: "frenchColourAccents",        on: true  },
    { id: "feminine",       key: "frenchColourFeminine",       on: true  },
    { id: "masculine",      key: "frenchColourMasculine",      on: true  },
    { id: "falsefriends",   key: "frenchColourFalse",          on: true  },
    { id: "que",            key: "frenchColourQue",            on: true  },
    { id: "etre",           key: "frenchColourEtre",           on: true  },
    { id: "silent",         key: "frenchColourSilent",         on: false },
    { id: "liaison",        key: "frenchColourLiaison",        on: false }
]);
const frenchOn = frenchColour.on;

// Whole words: word -> [switch it belongs to, colour]. Forms with an apostrophe are stored
// with both the straight and the curly apostrophe.
const FR_WORDS = {};
function frAdd(group, colour, words) {
    words.split(" ").forEach(function(w) {
        FR_WORDS[w] = [group, colour];
        FR_WORDS[w.replace(/'/g, "\u2019")] = [group, colour];
    });
}
frAdd("articles", "m", "le un du au");
frAdd("articles", "f", "la une");
frAdd("articles", "e", "les des aux l'");                    // plurals and l' do not show gender
frAdd("possessives", "m", "mon ton son");                    // also used before feminine nouns starting with a vowel (mon amie)
frAdd("possessives", "f", "ma ta sa");
frAdd("possessives", "e", "mes tes ses nos vos notre votre leur leurs");
frAdd("demonstratives", "m", "ce cet");
frAdd("demonstratives", "f", "cette");
frAdd("demonstratives", "e", "ces");
const FR_CE_SKIP = new Set("qui que qu dont est sont n ne soit sera était fut".split(" "));    // ce qui, ce que, c'est ... are not "this"

// Endings. -ment (adverbs too), -eur (mixed) and -té/-ité (participles, and été, côté) are left out on purpose.
const FR_FEMININE_ENDINGS = ["tions", "tion", "sions", "sion", "esses", "esse", "euses", "euse", "trices", "trice", "aisons", "aison"];
const FR_NOT_FEMININE = new Set("cesse blesse dresse faisons défaisons refaisons satisfaisons plaisons".split(" "));     // verb forms
const FR_MASCULINE_ENDINGS = ["ages", "age", "ismes", "isme", "eaux", "eau"];
const FR_NOT_MASCULINE = new Set("page pages plage plages cage cages image images nage nages rage sage sages sauvage sauvages peau peaux eau eaux".split(" "));

// False friends (the list is short on purpose: if in doubt, a word is left out). Plurals are matched too.
const FR_FALSE_FRIENDS_LIST = "pain raisin prune préservatif collège librairie crayon stage patron location tissu bague " +
    "glace médecin ordonnance blessure injure déception conférence";
const FR_FALSE_FRIENDS = new Set();
FR_FALSE_FRIENDS_LIST.split(" ").forEach(function(w) { FR_FALSE_FRIENDS.add(w); FR_FALSE_FRIENDS.add(w + "s"); });

// être + participle: a form of être, then (maybe one small word, then) a past participle.
const FR_ETRE = new Set(("suis es est sommes êtes sont étais était étions étiez étaient serai seras sera serons serez seront " +
    "serais serait serions seriez seraient fus fut fûmes fûtes furent sois soit soyons soyez soient").split(" "));
const FR_ADVERBS = new Set("pas jamais plus déjà encore toujours bien vite enfin souvent tôt tard très assez trop si".split(" "));
const FR_PARTICIPLES = new Set(("parti partie partis parties sorti sortie sortis sorties venu venue venus venues devenu devenue devenus devenues " +
    "revenu revenue revenus revenues descendu descendue descendus descendues mort morte morts mortes").split(" "));
function frenchIsParticiple(c) {
    return (c.length >= 3 && /^.{2,}(é|ée|és|ées)$/.test(c)) || FR_PARTICIPLES.has(c);
}
// How many letters of the participle carry the agreement, and which gender they show.
function frenchParticipleEnd(c) {
    if (/ées$/.test(c)) return [3, "f"];
    if (/ée$/.test(c)) return [2, "f"];
    if (/és$/.test(c)) return [2, "m"];
    if (/é$/.test(c)) return [1, "m"];
    if (/es$/.test(c)) return [2, "f"];
    if (/e$/.test(c)) return [1, "f"];
    return [1, "m"];
}

// Liaison: only the sure cases. These words link to a next word that starts with a vowel or a
// silent h. Not before an h aspiré word, onze, oui or et. petit, grand and bon only count right
// after a determiner (un petit appartement, but not il est grand à ...).
const FR_LIAISON_WORDS = new Set(("les des ces mes tes ses nos vos leurs aux deux trois nous vous ils elles dans sans sous chez très " +
    "un mon ton son on en").split(" "));
const FR_LIAISON_ADJECTIVES = new Set("petit grand bon".split(" "));
const FR_DETERMINERS = new Set("un une le la les mon ton son ma ta sa ce cet cette ces des du notre votre leur".split(" "));
const FR_NO_LIAISON_NEXT = new Set(("et onze onzième oui ouais haricot haricots hache haine hall halle hamster handicap hanche hangar hareng " +
    "harpe hasard hâte haut haute hauts hautes hérisson héros hibou hockey homard honte hors huit huitième hurler hurlement housse " +
    "havre héron hêtre hollandais hongrie").split(" "));

// Silent final letters. Only the patterns that are right nearly always; the words below are
// the exceptions where the letter IS said. -ent, and a lone final -t, -d, -p or -g, are left alone.
const FR_MONO_E = new Set("le de ne je me te se ce que".split(" "));
const FR_SILENT_EXCEPTIONS = new Set(("plus fils sens ours bus tennis lys as os mars six dix tous index virus cursus bonus campus jadis " +
    "maïs hélas atlas express stress gaz quiz hiver enfer cher hier amer super cancer fier mer fer ver").split(" "));
function frenchEndSilent(core, n) {
    if (FR_SILENT_EXCEPTIONS.has(core) || n < 3) return null;
    if (n >= 4 && /[aeiouyéèêàâîïôûùümnr](ts|ds|ps|gs)$/.test(core)) return [n - 2, n];
    if (n >= 4 && /es$/.test(core)) return [n - 2, n];
    if (/[^s]s$/.test(core)) return [n - 1, n];
    if (/[xz]$/.test(core)) return [n - 1, n];
    if (/e$/.test(core) && !FR_MONO_E.has(core)) return [n - 1, n];
    if (n >= 4 && /er$/.test(core)) return [n - 1, n];
    return null;
}

function frenchWordHtml(word, ctx) {
    const lower = word.toLowerCase();
    const letters = Array.from(word);
    const low = Array.from(lower);
    const n = letters.length;
    const elided = /['\u2019]$/.test(word);            // l', qu', d' ... the apostrophe is part of the word
    const nc = elided ? n - 1 : n;
    const core = elided ? lower.slice(0, -1) : lower;
    const group = new Array(n).fill("");
    const under = new Array(n).fill("");
    const paint = function(from, to, name) { for (let i = from; i < to; i++) group[i] = name; };

    // Later steps paint over earlier ones: accents, then endings, then the participle ending,
    // then whole words. Grey (silent letters) is added last and only on letters with no colour.
    if (frenchOn.accents) {
        letters.forEach(function(ch, i) { if (/[éèêëàâîïôûùüÿ]/i.test(ch)) group[i] = "a"; });
    }
    if (!elided && frenchOn.feminine && !FR_NOT_FEMININE.has(core)) {
        const ending = FR_FEMININE_ENDINGS.find(function(e) { return core.endsWith(e) && nc > e.length; });
        if (ending) paint(nc - ending.length, nc, "f");
    }
    if (!elided && frenchOn.masculine && !FR_NOT_MASCULINE.has(core)) {
        const ending = FR_MASCULINE_ENDINGS.find(function(e) { return core.endsWith(e) && nc > e.length; });
        if (ending) paint(nc - ending.length, nc, "m");
    }
    if (ctx.participle && frenchOn.etre) {
        const end = frenchParticipleEnd(core);
        paint(n - end[0], n, end[1]);
    }
    const known = FR_WORDS[lower];
    if (known && !ctx.skip && frenchOn[known[0]]) paint(0, n, known[1]);
    if (frenchOn.que && (lower === "que" || lower === "qu'" || lower === "qu\u2019")) paint(0, n, "q");
    if (frenchOn.falsefriends && !elided && FR_FALSE_FRIENDS.has(core)) paint(0, n, "b");
    if (ctx.liaison && frenchOn.liaison) under[n - 1] = "l";
    if (frenchOn.silent && !elided) {
        const cut = frenchEndSilent(core, nc);
        if (cut) for (let i = cut[0]; i < cut[1]; i++) if (!group[i] && !under[i]) group[i] = "g";
        low.forEach(function(ch, i) {
            // h is always silent, except in the pairs ch, ph, th, sh
            if (ch === "h" && (i === 0 || !/[cpts]/.test(low[i - 1])) && !group[i]) group[i] = "g";
        });
    }
    const html = colourLettersHtml(letters, group, "fr-", under);
    return ctx.aux && frenchOn.etre ? '<span class="fr-u">' + html + "</span>" : html;
}

function highlightFrench(text) {
    // Words are runs of letters, with a closing apostrophe kept on (l', qu', d').
    const parts = text.normalize("NFC").split(/([\p{L}\p{M}]+['\u2019]?)/u);
    const wordAt = [];
    for (let i = 1; i < parts.length; i += 2) wordAt.push(i);
    const coreOf = function(s) { return s.toLowerCase().replace(/['\u2019]$/, ""); };
    const isElided = function(s) { return /['\u2019]$/.test(s); };
    const onlySpace = function(s) { return /^\s+$/.test(s); };
    const aux = {};
    const participle = {};
    const liaison = {};
    const skip = {};
    wordAt.forEach(function(pos, k) {
        const c = coreOf(parts[pos]);
        const elided = isElided(parts[pos]);
        const nextPos = wordAt[k + 1];
        // être + participle (only spaces between, so nothing is paired across a comma)
        if (!elided && FR_ETRE.has(c)) {
            for (let j = k + 1; j < wordAt.length; j++) {
                if (!onlySpace(parts[wordAt[j] - 1])) break;
                const next = coreOf(parts[wordAt[j]]);
                if (!isElided(parts[wordAt[j]]) && frenchIsParticiple(next)) { aux[pos] = true; participle[wordAt[j]] = true; break; }
                if (!FR_ADVERBS.has(next)) break;
            }
        }
        // ce qui, ce que, c'est ... : ce is not "this" there
        if (c === "ce" && nextPos && onlySpace(parts[nextPos - 1]) && FR_CE_SKIP.has(coreOf(parts[nextPos]))) skip[pos] = true;
        // liaison: the next word must start with a vowel or a silent h, and follow after spaces only
        const afterHyphen = /[-\u2010\u2011]$/.test(parts[pos - 1]);
        const canLink = !elided && !afterHyphen && nextPos && onlySpace(parts[nextPos - 1]) && !isElided(parts[nextPos])
            && /^[aeiouyàâäéèêëîïôöùûüœæh]/i.test(parts[nextPos]) && !FR_NO_LIAISON_NEXT.has(coreOf(parts[nextPos]));
        if (canLink && FR_LIAISON_WORDS.has(c)) liaison[pos] = true;
        if (canLink && FR_LIAISON_ADJECTIVES.has(c)) {
            const prevPos = wordAt[k - 1];
            if (prevPos && onlySpace(parts[pos - 1]) && FR_DETERMINERS.has(coreOf(parts[prevPos]))) liaison[pos] = true;
        }
    });
    return parts.map(function(piece, i) {
        return i % 2 ? frenchWordHtml(piece, { aux: aux[i], participle: participle[i], liaison: liaison[i], skip: skip[i] }) : escapeHtml(piece);
    }).join("");
}


// ── Colour German ─────────────────────────────────────────────────
// Off until the user switches it on (Settings > Colour and layout > Language colouring); each group has
// its own switch. This changes how German text LOOKS only, and every rule is a plain word or ending test.
//   nouns             capitalised words in the middle of a sentence (sky blue); not the polite Sie, Ihnen,
//                     Ihr ... and not a word that starts a sentence, where a capital says nothing
//   gender endings    on capitalised words: -ung -heit -keit -schaft -tät -ion feminine (red),
//                     -chen -lein -ment -um neuter (green); the ending only
//   accusative        durch für gegen ohne um bis (violet)
//   dative            aus außer bei mit nach seit von zu gegenüber (orange)
//   two-way           an auf hinter in neben über unter vor zwischen (teal)
//   verb at the end   weil dass ob wenn als obwohl damit während bevor nachdem ... (amber)
//   separable prefix  ab an auf aus ein mit nach vor zu zurück ... straight before , . ! ? ; : or the end
//                     of the text (pink line); this wins over the preposition colours
// The app cannot tell one kind of word from another, so the lists are plain and the known wrong cases
// (um ... zu, als meaning "than", a noun at the start of a sentence) are accepted.
const germanColour = setupLanguageColour("german", "germanColour", [
    { id: "nouns",        key: "germanColourNouns",        on: true },
    { id: "endings",      key: "germanColourEndings",      on: true },
    { id: "accusative",   key: "germanColourAccusative",   on: true },
    { id: "dative",       key: "germanColourDative",       on: true },
    { id: "twoway",       key: "germanColourTwoWay",       on: true },
    { id: "conjunctions", key: "germanColourConjunctions", on: true },
    { id: "separable",    key: "germanColourSeparable",    on: true }
]);
const germanOn = germanColour.on;

const DE_WORDS = Object.create(null);           // word -> [switch it belongs to, colour]
function deAdd(group, colour, words) {
    words.split(" ").forEach(function(w) { DE_WORDS[w] = [group, colour]; });
}
deAdd("accusative", "ac", "durch für gegen ohne um bis durchs fürs ums");
deAdd("dative", "da", "aus außer bei mit nach seit von zu gegenüber beim vom zum zur");
deAdd("twoway", "tw", "an auf hinter in neben über unter vor zwischen am im ans ins aufs übers unters vors");
deAdd("conjunctions", "cj", "weil dass daß ob wenn als obwohl damit während bevor nachdem falls sobald indem solange ehe seitdem obgleich sofern soweit");
const DE_SEPARABLE = new Set("ab an auf aus bei ein mit nach vor zu zurück weg fest los vorbei zusammen hin her heraus hinaus herein hinein hoch".split(" "));
const DE_POLITE = new Set("sie ihnen ihr ihre ihrem ihren ihrer ihres".split(" "));
// Little words that are capitalised only at the start of a sentence, or after a colon or a quotation mark
// (Er sagte: "Das Haus ..."). They are never nouns, so they are not coloured as nouns.
const DE_FUNCTION = new Set(("der die das den dem des ein eine einen einem einer eines kein keine keinen keinem keiner er es wir ich du man " +
    "mein meine meinen meinem meiner dein deine sein seine seinen seinem seiner unser unsere unseren euer eure " +
    "dieser diese dieses diesem diesen jeder jede jedes jeden alle viele einige manche und oder aber denn doch auch nur noch schon " +
    "wie was wer wen wem wessen wo wann wieso weshalb warum da dort hier jetzt dann nun so ja nein heute gestern").split(" "));
const DE_MONTHS = new Set("januar jänner februar märz april mai juni juli august september oktober november dezember".split(" "));
// Capitalised words that end like a gender ending but are not what the ending says. (A word that ends in
// -schen, such as Menschen, is left out by a rule in germanEnding.)
const DE_NO_ENDING = new Set(("warum darum worum herum drum kuchen kuchens drachen rechen rachen wochen sachen sprachen ursachen " +
    "küchen buchen eichen kirchen leichen seuchen furchen moment moments zement zements konsument konsuments " +
    "irrtum irrtums reichtum reichtums hornung skorpion skorpions champion champions stadion stadions").split(" "));
const DE_OPENERS = "\"'„“‚‘»«([—–-";
const DE_FEMININE_RE = /^(.{2,}?)(ungen|ung|heiten|heit|keiten|keit|schaften|schaft|täten|tät|ionen|ion)$/;
const DE_NEUTER_RE = /^(.{2,}?)(chens|chen|leins|lein|ments|ment|ums|um)$/;

// Is the word at parts[i] the first word of a sentence? (Looks back over spaces and opening quotes
// or brackets; a full stop after a number is an ordinal, as in "am 3. Oktober".)
function deAtSentenceStart(parts, i, word) {
    for (let j = i - 1; j >= 0; j--) {
        if (j % 2) return false;                              // a word comes first: still in the sentence
        const piece = parts[j];
        for (let k = piece.length - 1; k >= 0; k--) {
            const ch = piece.charAt(k);
            if (ch === "\n") return true;
            if (/\s/.test(ch) || DE_OPENERS.indexOf(ch) !== -1) continue;
            if (ch === "." && /\d/.test(piece.charAt(k - 1))) return !DE_MONTHS.has(word.toLowerCase());
            return ".!?…".indexOf(ch) !== -1;
        }
    }
    return true;                                               // nothing before it
}

// The gender ending of a capitalised word, or null: { stem, ending, cls } (cls f = feminine, s = neuter).
function germanEnding(word, lower, atStart) {
    if (DE_NO_ENDING.has(lower) || /(sprung|schwung)s?$/.test(lower)) return null;
    let m = DE_FEMININE_RE.exec(lower);
    if (m) return { stem: word.slice(0, m[1].length), ending: word.slice(m[1].length), cls: "f" };
    m = DE_NEUTER_RE.exec(lower);
    if (m) {
        if (m[2].indexOf("chen") === 0 && (atStart || /s$/.test(m[1]))) return null;   // Machen Sie ...   Menschen
        return { stem: word.slice(0, m[1].length), ending: word.slice(m[1].length), cls: "s" };
    }
    return null;
}

function germanWordHtml(word, ctx) {
    const lower = word.toLowerCase();
    if (germanOn.separable && DE_SEPARABLE.has(lower) && ctx.clauseEnd) {
        return '<span class="de-sp">' + escapeHtml(word) + "</span>";
    }
    const known = DE_WORDS[lower];
    if (known) return germanOn[known[0]] ? '<span class="de-' + known[1] + '">' + escapeHtml(word) + "</span>" : escapeHtml(word);
    const first = word.charAt(0);
    if (word.length < 2 || first === first.toLowerCase()) return escapeHtml(word);     // not capitalised
    const asNoun = germanOn.nouns && !ctx.start && !DE_POLITE.has(lower) && !DE_FUNCTION.has(lower);
    const shouting = word === word.toUpperCase();                                      // USA, BMW: no endings
    const ending = (germanOn.endings && !shouting) ? germanEnding(word, lower, ctx.start) : null;
    if (ending) {
        const stem = ending.stem ? (asNoun ? '<span class="de-n">' + escapeHtml(ending.stem) + "</span>" : escapeHtml(ending.stem)) : "";
        return stem + '<span class="de-' + ending.cls + '">' + escapeHtml(ending.ending) + "</span>";
    }
    return asNoun ? '<span class="de-n">' + escapeHtml(word) + "</span>" : escapeHtml(word);
}

function highlightGerman(text) {
    const parts = text.normalize("NFC").split(/([\p{L}\p{M}]+)/u);
    return parts.map(function(piece, i) {
        if (!(i % 2)) return escapeHtml(piece);
        const after = parts[i + 1] || "";
        return germanWordHtml(piece, {
            start: deAtSentenceStart(parts, i, piece),
            clauseEnd: /^["'“”‘’«»)\]]*(?:[,.!?;:]|$)/.test(after)      // where a separated prefix usually stands
        });
    }).join("");
}


// ── Colour Korean ─────────────────────────────────────────────────
// Off until the user switches it on (Settings > Colour and layout > Language colouring); each group has its
// own switch. Only the particle or ending is coloured, never the word before it.
//   topic and subject   은/는 amber, 이/가 sky blue (like Japanese は and が), 께서
//   object              을/를 green (like を)
//   place and direction 에 에서 에게 한테 께 (으)로 부터 까지 보다 처럼 (teal)
//   linking             의 와/과 (이)랑 하고 도 만 (violet)
//   connectors          -고 -아서 -(으)니까 -지만 -는데 -(으)면 -(으)려고 -(으)러 (orange)
//   sentence endings    -습니다 -ㅂ니다 -아요 -예요 -세요 -죠 -았다 -ㄴ다 -이다 ... only at the end of a sentence (pink)
// Korean particles come in pairs chosen by the syllable before them: 은 after a consonant, 는 after a vowel;
// 이/가, 을/를, 과/와, 이랑/랑, 으로/로 likewise. Checking that removes most false hits: 아이 cannot be 아 + the
// subject 이, because 이 only follows a consonant. The few words that still look like a particle are listed
// below (함께, 서로, 많이, 고양이 ...). Known wrong cases that are accepted: verb forms that end in -는 or -은
// (the list below holds the common ones), 공부하고 (a verb) is coloured as the particle 하고, and a noun that
// happens to end like a connector or ending.
const koreanColour = setupLanguageColour("korean", "koreanColour", [
    { id: "topic",      key: "koreanColourTopic",      on: true },
    { id: "object",     key: "koreanColourObject",     on: true },
    { id: "place",      key: "koreanColourPlace",      on: true },
    { id: "linking",    key: "koreanColourLinking",    on: true },
    { id: "connectors", key: "koreanColourConnectors", on: true },
    { id: "endings",    key: "koreanColourEndings",    on: true }
]);
const koreanOn = koreanColour.on;
const KO_GROUP = { t: "topic", s: "topic", o: "object", p: "place", l: "linking", c: "connectors", e: "endings" };

// The sound that ends a syllable: 0 none (a vowel), 8 ㄹ, 4 ㄴ, 17 ㅂ, anything else is another consonant.
function koJong(ch) {
    const c = ch.charCodeAt(0) - 0xAC00;
    return (c >= 0 && c < 11172) ? c % 28 : -1;
}
function koFits(need, prev) {                    // does the syllable before suit this particle or ending?
    const j = koJong(prev);
    if (j < 0) return false;
    switch (need) {
        case "vowel": return j === 0;
        case "cons":  return j > 0;
        case "vr":    return j === 0 || j === 8;      // vowel or ㄹ (로, 면, 니까)
        case "cnr":   return j > 0 && j !== 8;        // a consonant other than ㄹ (으로, 으면, 으니까)
        case "nun":   return j === 4;                 // ㄴ (한다, 그런데)
        case "bieup": return j === 17;                // ㅂ (합니다)
        default:      return true;
    }
}
// [particle, what must come before it, colour]  (longest first)
const KO_PARTICLES = [
    ["에게서", "any", "p"], ["한테서", "any", "p"], ["께서", "any", "s"], ["에서", "any", "p"], ["에게", "any", "p"], ["한테", "any", "p"],
    ["부터", "any", "p"], ["까지", "any", "p"], ["보다", "any", "p"], ["처럼", "any", "p"], ["이랑", "cons", "l"], ["하고", "any", "l"],
    ["으로", "cnr", "p"], ["에", "any", "p"], ["께", "any", "p"], ["로", "vr", "p"], ["랑", "vowel", "l"], ["와", "vowel", "l"],
    ["과", "cons", "l"], ["의", "any", "l"], ["은", "cons", "t"], ["는", "vowel", "t"], ["이", "cons", "s"], ["가", "vowel", "s"],
    ["을", "cons", "o"], ["를", "vowel", "o"], ["도", "any", "l"], ["만", "any", "l"]
];
// Words that end like a particle but are not one: by tail (any word ending so) and by whole word.
const KO_BAD_TAIL = {
    "는": ["하는", "되는", "시키는"],
    "은": ["좋은", "작은", "많은", "같은", "높은", "낮은", "먹은", "읽은", "받은", "입은", "잡은", "앉은", "찾은", "깊은", "넓은", "좁은", "짧은", "젊은", "늙은", "밝은"],
    "이": ["놀이", "먹이", "높이", "깊이", "넓이", "같이", "많이", "굳이", "일일이", "가까이", "곳곳이", "집집이", "나날이", "다달이", "샅샅이", "겹겹이", "고양이"],
    "가": ["화가", "만화가", "정치가", "여가", "시가"],
    "도": ["지도", "정도", "온도", "속도", "제도", "한도", "태도", "강도", "각도", "농도", "습도", "밀도", "진도", "국도", "고도", "인도", "제주도", "경도", "위도", "구도", "연도", "부도"],
    "의": ["회의", "동의", "주의", "정의", "의의", "대의", "합의", "협의", "논의", "토의", "호의", "적의", "거의", "심의", "상의", "결의", "건의", "제의"],
    "로": ["서로", "스스로", "대로", "도로", "지로", "프로", "유로", "미로", "고로", "모로"],
    "과": ["학과", "결과", "성과", "교과", "외과", "내과", "안과", "소과"],
    "랑": ["사랑"],
    "와": ["도와"],
    "만": ["다만", "그만", "이만", "저만"],
    "께": ["함께"]
};
const KO_BAD_WORD = {      // the whole word is a verb form: 가는 (going), not 가 + 는
    "는": ["가는", "오는", "보는", "쓰는", "주는", "사는", "자는", "타는", "아는", "우는", "드는", "만나는", "보내는", "다니는", "모르는", "부르는",
        "기다리는", "가르치는", "만드는", "나누는", "마시는", "느끼는"]
};
function koBadParticle(text, head) {
    const tails = KO_BAD_TAIL[text];
    if (tails && tails.some(function(t) { return head.endsWith(t); })) return true;
    const words = KO_BAD_WORD[text];
    return !!(words && words.indexOf(head) !== -1);
}
// The particle that ends word[0..end), or null: { text, cls, start }. allowed = the colours that may match.
function koMatchParticle(word, end, allowed, final) {
    const head = word.slice(0, end);
    for (let i = 0; i < KO_PARTICLES.length; i++) {
        const p = KO_PARTICLES[i];
        const text = p[0];
        if (allowed.indexOf(p[2]) === -1) continue;
        if (head.length <= text.length || !head.endsWith(text)) continue;
        if (text === "보다" && final) continue;                                  // 바라보다: a verb at the end of a sentence
        if (!koFits(p[1], head.charAt(head.length - text.length - 1))) continue;
        if (koBadParticle(text, head)) continue;
        return { text: text, cls: p[2], start: head.length - text.length };
    }
    return null;
}
// One or two particles at the end of the word (에서는, 으로는, 에도, 와는 ...), left to right, or null.
function koParticles(word, final) {
    const outer = koMatchParticle(word, word.length, "tsolp", final);
    if (!outer) return null;
    const found = [outer];
    if ("은는도만".indexOf(outer.text) !== -1) {
        const inner = koMatchParticle(word, outer.start, "pl", final);
        if (inner) found.unshift(inner);
    }
    return found;
}
// [ending, what must come before it]  (longest first); the ending is only looked for at the end of a sentence
const KO_ENDINGS = [
    ["습니다", "any"], ["습니까", "any"], ["니다", "bieup"], ["니까", "bieup"], ["이에요", "cons"], ["예요", "vowel"], ["에요", "any"],
    ["으세요", "cons"], ["세요", "vr"], ["네요", "any"], ["군요", "any"], ["지요", "any"], ["죠", "any"], ["아요", "any"], ["어요", "any"],
    ["해요", "any"], ["여요", "any"], ["요", "vowel"], ["었다", "any"], ["았다", "any"], ["였다", "any"], ["했다", "any"], ["겠다", "any"],
    ["는다", "any"], ["이다", "any"], ["있다", "any"], ["없다", "any"], ["하다", "any"], ["다", "nun"]
];
const KO_BAD_ENDING = ["수요", "주요", "소요", "개요"];
const KO_BARE_OK = ["해요", "했다", "해서"];       // the stem is fused into these, so the word can be just the ending
function koEnding(word) {
    if (KO_BAD_ENDING.some(function(w) { return word.endsWith(w); })) return null;
    for (let i = 0; i < KO_ENDINGS.length; i++) {
        const text = KO_ENDINGS[i][0];
        if (!word.endsWith(text)) continue;
        if (word.length <= text.length && !(word.length === text.length && KO_BARE_OK.indexOf(text) !== -1)) continue;
        if (word.length === text.length || koFits(KO_ENDINGS[i][1], word.charAt(word.length - text.length - 1))) return { text: text, start: word.length - text.length };
    }
    return null;
}
// [connector, what must come before it]  (longest first)
const KO_CONNECTORS = [
    ["으려고", "cnr"], ["려고", "vr"], ["으니까", "cnr"], ["니까", "vr"], ["으면", "cnr"], ["면", "vr"], ["으러", "cnr"], ["러", "vr"],
    ["지만", "any"], ["는데", "any"], ["은데", "cons"], ["데", "nun"], ["아서", "any"], ["어서", "any"], ["해서", "any"], ["여서", "any"],
    ["워서", "any"], ["고", "any"]
];
const KO_BAD_CONNECTOR = {
    "고": ["광고", "창고", "경고", "기고", "선고", "신고", "통고", "재고", "비고", "상고", "회고", "예고", "원고", "하고"],   // 하고 is the particle
    "면": ["화면", "표면", "지면", "라면", "서면", "해면", "사면", "구면"]
};
// 가서 와서 봐서 ...: the stem is fused into the first syllable, so only the 서 is the connector
const KO_FUSED = ["가서", "와서", "봐서", "줘서", "써서", "사서", "자서", "타서", "서서", "내서"];
function koConnector(word) {
    for (let i = 0; i < KO_FUSED.length; i++) {
        if (word.endsWith(KO_FUSED[i])) return { text: "서", start: word.length - 1 };
    }
    for (let i = 0; i < KO_CONNECTORS.length; i++) {
        const text = KO_CONNECTORS[i][0];
        if (!word.endsWith(text)) continue;
        if (word.length <= text.length && !(word.length === text.length && KO_BARE_OK.indexOf(text) !== -1)) continue;
        if (word.length === text.length) return { text: text, start: 0 };
        if (!koFits(KO_CONNECTORS[i][1], word.charAt(word.length - text.length - 1))) continue;
        const bad = KO_BAD_CONNECTOR[text];
        if (bad && bad.some(function(w) { return word.endsWith(w); })) continue;
        return { text: text, start: word.length - text.length };
    }
    return null;
}
function koColour(cls, text) {
    return koreanOn[KO_GROUP[cls]] ? '<span class="ko-' + cls + '">' + escapeHtml(text) + "</span>" : escapeHtml(text);
}
function koreanWordHtml(word, final) {
    const ending = final ? koEnding(word) : null;
    if (ending) return escapeHtml(word.slice(0, ending.start)) + koColour("e", ending.text);
    const connector = koConnector(word);
    if (connector) return escapeHtml(word.slice(0, connector.start)) + koColour("c", connector.text);
    const particles = koParticles(word, final);
    if (particles) {
        return escapeHtml(word.slice(0, particles[0].start)) +
            particles.map(function(p) { return koColour(p.cls, p.text); }).join("");
    }
    return escapeHtml(word);
}
function highlightKorean(text) {
    const parts = text.normalize("NFC").split(/([\uAC00-\uD7A3]+)/);
    return parts.map(function(piece, i) {
        if (!(i % 2)) return escapeHtml(piece);
        const after = parts[i + 1] || "";
        return koreanWordHtml(piece, /^["'“”‘’「」『』)\]]*(?:[.!?…~。]|\n|$)/.test(after));   // the last word of a sentence
    }).join("");
}


// ── Colour English ────────────────────────────────────────────────
// Plain word lists (the app cannot tell one use of a word from another).
// "l2" / "l1" are not colour groups: they choose which side of a lesson is coloured.
const englishColour = setupLanguageColour("english", "englishColour", [
    { id: "l2",           key: "englishColourL2",           on: true },
    { id: "l1",           key: "englishColourL1",           on: true },
    { id: "linking",      key: "englishColourLinking",      on: true },
    { id: "modals",       key: "englishColourModals",       on: true },
    { id: "articles",     key: "englishColourArticles",     on: true },
    { id: "prepositions", key: "englishColourPrepositions", on: true }
]);
const englishOn = englishColour.on;
const EN_LINKING = new Set(["although", "though", "because", "since", "unless", "whereas", "while", "whilst",
    "however", "therefore", "moreover", "furthermore", "nevertheless", "meanwhile", "consequently",
    "which", "who", "whom", "whose"]);
const EN_RELATIVE = new Set(["which", "who", "whom", "whose"]);
const EN_MODALS = new Set(["will", "would", "can", "could", "shall", "should", "may", "might", "must", "ought",
    "cannot", "can't", "won't", "wouldn't", "couldn't", "shouldn't", "mustn't", "mightn't", "shan't"]);
const EN_ARTICLES = new Set(["a", "an", "the"]);
const EN_PREPOSITIONS = new Set(["in", "on", "at", "by", "for", "with", "about", "against", "between", "into",
    "onto", "through", "during", "before", "after", "above", "below", "from", "under", "over", "without",
    "of", "among", "towards", "within", "upon"]);

function englishColourFor(side) {
    return englishColour.enabled && !!englishOn[side];
}

function highlightEnglish(text) {
    // Words (with any apostrophe inside them) are every second piece
    const pieces = String(text).split(/(\p{L}+(?:['\u2019]\p{L}+)*)/u);
    return pieces.map(function(piece, i) {
        if (!(i % 2)) return escapeHtml(piece);
        const lower = piece.toLowerCase().replace(/\u2019/g, "'");
        const wrap = function(cls, part) { return '<span class="en-' + cls + '">' + escapeHtml(part) + "</span>"; };
        const before = pieces[i - 1], after = pieces.slice(i + 1).join("");
        const startsSentence = /(^|[.!?]["'\u201d\u2019)]*)\s*["'\u201c\u2018(]*$/.test(pieces.slice(0, i).join(""));

        if (englishOn.linking && (EN_LINKING.has(lower) || (lower === "even" && /^\s+though\b/i.test(after)))) {
            // "Which one?" is a question, not a link
            const question = EN_RELATIVE.has(lower) && (startsSentence || /^[^.!]*\?/.test(after));
            if (!question) return wrap("link", piece);
        }
        if (englishOn.modals) {
            // May the month, and "5 May", are left plain
            const month = piece === "May" && (!startsSentence || /^\s*\d/.test(after) || /\d\s*$/.test(before));
            if (EN_MODALS.has(lower) && !month) return wrap("modal", piece);
            if (/'ll$/.test(lower)) return escapeHtml(piece.slice(0, -3)) + wrap("modal", piece.slice(-3));
        }
        if (englishOn.articles && EN_ARTICLES.has(lower)) return wrap("art", piece);
        if (englishOn.prepositions && EN_PREPOSITIONS.has(lower)) return wrap("prep", piece);
        return escapeHtml(piece);
    }).join("");
}


// ── The "Language colouring" pop-up ───────────────────────────────
// One button in Settings opens it. It holds a section for each language (its own switches,
// moved here from the View box) and one sample line per language that shows the colours as
// they are ticked. The samples are drawn with the same colouring as the reading screen.
const colourOpenButton = document.getElementById("colour-open");
const colourSummary = document.getElementById("colour-summary");
const COLOUR_SAMPLES = [
    { id: "japanese",   name: "Japanese",   text: "私は猫を見ました。",
      on: function() { return japaneseHighlightEnabled; }, html: function(t) { return highlightJapanese(t); } },
    { id: "russian",    name: "Russian",    text: "Мой друг и я идём в парк.",
      on: function() { return russianColourEnabled; }, html: function(t) { return highlightRussian(t, false); } },
    { id: "spanish",    name: "Spanish",    text: "Mi abuela me dijo que la situación era difícil.",
      on: function() { return spanishColour.enabled; }, html: function(t) { return highlightSpanish(t); } },
    { id: "italian",    name: "Italian",    text: "Quest'anno il mio amico è andato alla città.",
      on: function() { return italianColour.enabled; }, html: function(t) { return highlightItalian(t); } },
    { id: "portuguese", name: "Portuguese", text: "A minha avó disse que a situação era difícil.",
      on: function() { return portugueseColour.enabled; }, html: function(t) { return highlightPortuguese(t); } },
    { id: "french",     name: "French",     text: "Ils se sont installés dans un petit appartement.",
      on: function() { return frenchColour.enabled; }, html: function(t) { return highlightFrench(t); } },
    { id: "german",      name: "German",      text: "Weil die Miete günstig ist, wohnen sie in einer Wohnung neben dem Bahnhof. Für das Mädchen kauft er ein Geschenk, und morgens stehen sie mit der Zeitung früh auf.",
      on: function() { return germanColour.enabled; }, html: function(t) { return highlightGerman(t); } },
    { id: "korean",      name: "Korean",      text: "저는 어제 친구와 함께 학교에서 한국어를 공부했습니다. 날씨가 좋으면 공원에도 가요.",
      on: function() { return koreanColour.enabled; }, html: function(t) { return highlightKorean(t); } },
    { id: "english",     name: "English",     text: "Although I can't stay for the whole film, a friend who works at the cinema will save me a seat.",
      on: function() { return englishColour.enabled; }, html: function(t) { return highlightEnglish(t); } }
];
function updateColourPanel() {
    const active = [];
    COLOUR_SAMPLES.forEach(function(sample) {
        const box = document.getElementById("colour-sample-" + sample.id);
        const on = sample.on();
        if (on) active.push(sample.name);
        box.innerHTML = on ? sample.html(sample.text) : escapeHtml(sample.text);
        box.classList.toggle("colour-sample-off", !on);
    });
    const focusBox = document.getElementById("russian-italic-sample");
    focusBox.innerHTML = russianItalicFocus ? highlightRussianItalicFocus(focusBox.dataset.text) : escapeHtml(focusBox.dataset.text);
    focusBox.classList.toggle("colour-sample-off", !russianItalicFocus);
    const uprightBox = document.getElementById("russian-upright-sample");
    const uprightOn = russianItalicFocus && russianItalicUpright;
    uprightBox.innerHTML = uprightOn ? highlightRussianItalicFocus(uprightBox.dataset.text) : escapeHtml(uprightBox.dataset.text);
    uprightBox.classList.toggle("colour-sample-off", !uprightOn);
    if (russianItalicFocus && active.indexOf("Russian") === -1) active.push("Russian");
    colourSummary.textContent = active.length ? active.join(", ") + " on" : "Off";
}
// The languages of the lesson on screen come first (its L2, then its L1), or the language chip chosen
// on Home when no lesson is open. The rest keep the order they were built in (the order of the
// sections in the pop-up's HTML).
function orderColourSections() {
    const body = document.getElementById("colour-body");
    const sections = Array.from(body.querySelectorAll(":scope > .colour-section"));
    const built = ["japanese", "russian", "spanish", "italian", "portuguese", "french", "german", "korean", "english"];      // the order they were built in
    const buildOrder = built.concat(sections.map(function(s) { return s.id.replace("colour-section-", ""); })
        .filter(function(id) { return built.indexOf(id) === -1; }));                             // a language added later goes last
    const idOfCode = { ja: "japanese", ru: "russian", es: "spanish", it: "italian", pt: "portuguese", fr: "french", de: "german", ko: "korean", en: "english" };
    const first = [];
    function put(code) {
        const id = idOfCode[languagePrefix(code)];
        if (id && first.indexOf(id) === -1) first.push(id);
    }
    if (!readerScreen.hidden && currentBook) { put(currentBook.l2Code); put(currentBook.l1Code); }
    else if (homeFilter && homeFilter !== "all") put(homeFilter);
    const order = first.concat(buildOrder.filter(function(id) { return first.indexOf(id) === -1; }));
    order.forEach(function(id) {
        const section = document.getElementById("colour-section-" + id);
        if (section) body.appendChild(section);
    });
}
colourOpenButton.addEventListener("click", function() {
    orderColourSections();
    colourPanel.hidden = false;
    updateColourPanel();
    document.getElementById("colour-body").scrollTop = 0;
});
function closeColourPanel() { colourPanel.hidden = true; }
document.getElementById("colour-close").addEventListener("click", closeColourPanel);
document.getElementById("colour-done").addEventListener("click", closeColourPanel);
colourPanel.addEventListener("click", function(event) { if (event.target === colourPanel) closeColourPanel(); });
colourPanel.addEventListener("change", updateColourPanel);     // a real tap on a switch
updateColourPanel();

// ═══════════════════════════════════════════════════════════════
//  LINE BREAKS AND INDENTS
// ═══════════════════════════════════════════════════════════════
// Settings > Colour and layout > Line breaks. This only changes how text LOOKS on the reading
// screen and on Review cards: the text itself, the speech, tapping and copying are never touched.
// Five kinds of new line (all off to start with), each only where there is more text after it:
//   sentences   after 。！？ . ! ?   (the next line starts at the left edge)
//   commas      after 、 ， , ،     (an indented line)
//   colons      after ； ： ; :     (an indented line)
//   brackets    before ( （ [ ［ 【 and after the matching ) ） ] ］ 】   (indented lines)
//   quotes      after the closing 」 or 』 of an outermost Japanese quotation   (an indented line)
// The finder works on the plain text and the lines are then cut into the coloured text, so the
// colouring never changes. A full stop is NOT a sentence end when it sits inside brackets or
// quotes (Japanese), or comes after an abbreviation: the lists below, one per language, hold
// titles, Fig., p., ul., т. д., z. B., p. ex. ... A short abbreviation that cannot end a
// sentence is skipped whatever comes next; "number" ones (Fig. No. p. Vol.) only before a number;
// "final" ones (etc., a.m., и т. д.) can end a sentence, so they break before a capital letter.
// A missed break is a small thing and a wrong one cuts a sentence in two, so when in doubt: no break.
const LB_LANGS = [
    { id: "ja", name: "Japanese" }, { id: "ru", name: "Russian" }, { id: "es", name: "Spanish" },
    { id: "it", name: "Italian" }, { id: "pt", name: "Portuguese" }, { id: "fr", name: "French" },
    { id: "en", name: "English" }, { id: "other", name: "Other languages" }
];
const LB_ABBR_DATA = {
    en: {
        always: ["mr", "mrs", "ms", "mx", "messrs", "dr", "drs", "prof", "sr", "jr", "st", "mt", "ft", "gen", "col", "capt", "cpt",
            "lt", "sgt", "cpl", "pvt", "maj", "cmdr", "cdr", "adm", "rev", "hon", "pres", "gov", "sen", "rep", "supt", "det", "insp",
            "fr", "br", "vs", "v", "viz", "cf", "ca", "approx", "est", "dept", "univ", "assn", "assoc", "co", "corp", "inc", "ltd",
            "bros", "mfg", "mgr", "bldg", "blvd", "ave", "rd", "ln", "hwy", "apt", "ste", "jan", "feb", "apr", "jun", "jul", "aug",
            "sep", "sept", "oct", "nov", "dec", "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "ed", "eds", "trans",
            "repr", "op", "cit", "ibid", "min", "max", "avg", "incl", "excl", "misc", "dist", "div", "resp", "gal", "oz", "lbs", "hr",
            "hrs", "yr", "yrs", "wk", "wks", "sq", "esq", "fig", "figs", "i.e", "e.g", "n.b", "p.s", "ph.d", "m.d", "b.a", "m.a",
            "b.sc", "m.sc", "d.phil", "m.phil", "ll.b", "ll.m", "r.n", "d.d.s", "ct", "pl", "pkwy", "expy",
            "a.m", "p.m", "u.s", "u.k", "u.s.a", "u.n", "e.u", "b.c", "a.d", "b.c.e", "c.e", "et al"],
        number: ["no", "nos", "p", "pp", "pg", "pgs", "vol", "vols", "ch", "chap", "chs", "sec", "sect", "para", "paras", "art", "arts",
            "eq", "eqs", "ref", "refs", "pt", "pts", "tab", "tbl", "app", "appx", "ex", "exs", "fn", "fns", "l", "ll", "col", "cols",
            "ser", "cat", "cl", "ill", "pl", "lib"],
        final: ["etc"]
    },
    es: {
        always: ["sr", "sra", "srta", "sres", "srs", "dr", "dra", "dres", "drs", "prof", "profa", "lic", "ing", "arq", "gral", "cnel", "tte",
            "sgto", "fr", "mons", "excmo", "excma", "ilmo", "ilma", "d", "dña", "ud", "uds", "vd", "vds", "tel", "tfno", "apdo", "avda",
            "av", "ctra", "pza", "pl", "dpto", "depto", "c.p", "cf", "cfr", "vid", "ibíd", "op. cit", "loc. cit", "ss", "sig", "sigs",
            "ed", "eds", "trad", "ej", "aprox", "máx", "mín", "cía", "ltda", "vs", "dto", "entlo", "izq", "dcha", "ene", "feb", "abr",
            "jun", "jul", "ago", "sep", "sept", "oct", "nov", "dic", "p. ej", "por ej", "v. gr", "s. a", "s. l", "s. a. de c. v",
            "s. de r. l", "s. r. l", "mª", "pág", "págs", "cap", "caps", "art", "arts", "fig", "figs",
            "a. c", "d. c", "a. m", "p. m", "ee. uu", "a. e. c", "e. c"],
        number: ["n", "núm", "nro", "n.º", "nº", "p", "pp", "pág", "págs", "cap", "art", "vol", "vols", "t", "fig"],
        final: ["etc"]
    },
    it: {
        always: ["sig", "sigg", "sig.ra", "sig.na", "dott", "dott.ssa", "dr", "dr.ssa", "prof", "prof.ssa", "ing", "avv", "arch", "geom",
            "rag", "on", "cav", "comm", "gen", "col", "magg", "cap", "ten", "sen", "app", "s.e", "s.s", "fig", "figg", "es", "cfr", "cf",
            "sec", "sg", "sgg", "ss", "ca", "c.a", "ill.mo", "ill.ma", "gent", "spett", "egr", "chiar.mo", "ch.mo", "alb", "v.le",
            "p.zza", "c.so", "str", "fr", "s.p.a", "s.r.l", "s.n.c", "s.a.s", "s.d", "p. es", "ad es", "vol", "voll", "ed", "eds",
            "trad", "tel", "min", "max", "feb", "apr", "mag", "giu", "lug", "set", "sett", "ott", "nov", "dic", "lun", "pag", "pagg", "art", "artt",
            "a.c", "d.c", "a. c", "d. c"],
        number: ["n", "nn", "p", "pp", "pag", "pagg", "vol", "voll", "cap", "art", "artt", "tab", "par", "sez", "fig", "figg"],
        final: ["ecc"]
    },
    pt: {
        always: ["sr", "sra", "srta", "srs", "sras", "dr", "dra", "drs", "dras", "prof", "profa", "eng", "engª", "arq", "adv", "exmo", "exma",
            "ilmo", "ilma", "gen", "cel", "ten", "sgt", "pe", "fr", "mons", "sta", "sto", "tel", "fig", "figs", "cf", "vol", "vols", "ed",
            "eds", "trad", "ex", "aprox", "máx", "mín", "p. ex", "av", "trav", "pç", "ltda", "s.a", "cia", "dep", "sen", "min", "pres",
            "gov", "dir", "jan", "fev", "abr", "jun", "jul", "ago", "set", "out", "nov", "dez", "séc", "sécs", "cód", "tít", "pág", "págs",
            "cap", "caps", "art", "arts", "a. c", "d. c", "a.c", "d.c", "a.m", "p.m"],
        number: ["n", "nº", "n.º", "núm", "p", "pp", "pág", "págs", "cap", "art", "vol", "séc", "fig"],
        final: ["etc"]
    },
    fr: {
        always: ["m", "mm", "mme", "mmes", "mlle", "mlles", "dr", "pr", "me", "mgr", "st", "ste", "sts", "stes", "cie", "sté", "cdt", "cne",
            "lt", "col", "gén", "gal", "adj", "sgt", "cpl", "pdt", "prés", "vve", "fig", "figs", "tab", "tabl", "éd", "éds", "dir", "trad",
            "vol", "t", "chap", "ch", "art", "tel", "tél", "env", "c.-à-d", "c-à-d", "p. ex", "par ex", "cf", "ibid", "op. cit", "loc. cit",
            "sq", "sqq", "suiv", "s.v", "s.a", "s.a.r.l", "boul", "bd", "pl", "rte", "fbg", "qqn", "qqch", "qq", "approx", "max", "janv",
            "févr", "avr", "juill", "sept", "oct", "nov", "déc", "fol", "pp", "p", "av. j.-c", "apr. j.-c", "j.-c", "av. j.c", "apr. j.c"],
        number: ["n°", "no", "nos", "p", "pp", "t", "chap", "ch", "art", "vol", "tab", "tabl", "fol", "col", "fig"],
        final: ["etc"]
    },
    de: {
        always: ["hr", "fr", "dr", "prof", "dipl", "ing", "mag", "dir", "hrsg", "bd", "bde", "aufl", "abb", "tab", "kap", "abs", "art", "abschn",
            "ff", "f", "z. b", "d. h", "u. a", "o. ä", "u. ä", "v. a", "bzw", "bzgl", "ca", "evtl", "ggf", "inkl", "exkl", "vgl", "vs", "sog",
            "u. u", "i. a", "i. v", "i. d. r", "z. t", "z. z", "z. zt", "m. e", "n. chr", "v. chr", "mio", "mrd", "tsd", "st", "str", "std", "min",
            "sek", "jan", "feb", "jän", "mär", "apr", "jun", "jul", "aug", "sep", "sept", "okt", "nov", "dez", "tel", "pfr", "ev", "kath", "bes",
            "jh", "jhd", "geb", "gest", "verh", "gebr", "fa", "e. v", "ges", "verf", "übers", "anm", "hg", "ltd", "co", "d. i", "d. j", "d. m",
            "s. o", "s. u", "u. dgl", "nr", "nrn", "s"],
        number: ["nr", "nrn", "s", "kap", "abs", "art", "abb", "tab", "bd", "aufl"],
        final: ["usw", "etc", "usf", "u. a. m", "u. v. m", "u. s. w"],
        ordinal: true
    },
    ru: {
        always: ["т. е", "т. к", "т. н", "т. о", "т. ч", "т. с", "т. наз", "и. о", "см", "напр", "проф", "доц", "акад", "чл.-корр", "канд",
            "докт", "мл", "ст", "обл", "р-н", "п", "пп", "стр", "с", "рис", "табл", "илл", "гл", "ч", "т", "тт", "изд", "ред", "пер", "сост",
            "тыс", "млн", "млрд", "трлн", "руб", "коп", "долл", "экз", "шт", "кг", "км", "ок", "прим", "примеч", "букв", "лат", "греч", "англ",
            "франц", "рус", "ср", "зав", "нач", "полк", "подп", "тел", "эл", "ул", "пр", "пл", "наб", "бул", "просп", "г", "гг", "в", "вв",
            "кв", "д", "к", "корп", "оф", "пом", "эт", "мкр", "пос", "дер", "ст-ца", "хут", "оз", "о", "р", "г-н", "г-жа", "гр", "тов", "св",
            "янв", "февр", "апр", "авг", "сент", "окт", "нояб", "дек", "пн", "вт", "чт", "пт", "сб", "вс", "др", "пр", "проч", "т. пр", "см. также", "н. э", "до н. э"],
        number: ["п", "пп", "стр", "с", "рис", "табл", "илл", "гл", "ч", "т", "тт", "№"],
        final: ["т. д", "т. п", "и т. д", "и т. п", "и др", "и пр", "и проч"]
    }
};
const LB_ABBR_CACHE = {};
function lbAbbrRegex(list) {
    if (!list || !list.length) return null;
    const alts = list.map(function(a) {
        return a.split(/\.\s*|\s+/).filter(Boolean).map(function(p) { return p.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&"); })
            .join("(?:\\.\\s*|\\s+)");
    });
    return new RegExp("(?<![\\p{L}\\p{N}])(?:" + alts.join("|") + ")$", "iu");
}
// Every abbreviation made of several parts (z. B.  т. д.  e.g.), longest first. Used to tell that
// the FIRST dot of "z. B." is not the end of a sentence.
function lbMultiRegex(lists) {
    const all = [];
    lists.forEach(function(list) { (list || []).forEach(function(a) {
        if (a.split(/\.\s*|\s+/).filter(Boolean).length > 1) all.push(a);
    }); });
    if (!all.length) return null;
    all.sort(function(a, b) { return b.length - a.length; });
    const alts = all.map(function(a) {
        return a.split(/\.\s*|\s+/).filter(Boolean).map(function(p) { return p.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&"); })
            .join("(?:\\.\\s*|\\s+)");
    });
    return new RegExp("(?<![\\p{L}\\p{N}])(?:" + alts.join("|") + ")(?![\\p{L}])", "giu");
}
function lbAbbrFor(prefix) {
    const key = LB_ABBR_DATA[prefix] ? prefix : (prefix === "ja" ? "en" : "other");
    if (LB_ABBR_CACHE[key]) return LB_ABBR_CACHE[key];
    let data;
    if (key === "other") {          // a language without its own list: English and German together
        data = {
            always: LB_ABBR_DATA.en.always.concat(LB_ABBR_DATA.de.always),
            number: LB_ABBR_DATA.en.number.concat(LB_ABBR_DATA.de.number),
            final: LB_ABBR_DATA.en.final.concat(LB_ABBR_DATA.de.final)
        };
    } else data = LB_ABBR_DATA[key];
    LB_ABBR_CACHE[key] = {
        always: lbAbbrRegex(data.always), number: lbAbbrRegex(data.number),
        final: lbAbbrRegex(data.final), ordinal: !!data.ordinal,
        multi: lbMultiRegex([data.always, data.number, data.final])
    };
    return LB_ABBR_CACHE[key];
}

const LB_OPEN = {
    "(": [")"], "（": ["）"], "[": ["]"], "［": ["］"], "【": ["】"], "「": ["」"], "『": ["』"], "〈": ["〉"], "《": ["》"],
    "〔": ["〕"], "«": ["»"], "‹": ["›"], "“": ["”"], "„": ["“", "”"]
};
const LB_ROUND = "([（［【";                       // the brackets that get lines of their own (not 「」 quotes)
const LB_CJK_MARKS = "。．！？‼⁇⁈⁉";
const LB_MARK_CHARS = ".!?…؟" + LB_CJK_MARKS;
const LB_COMMAS = ",、，،﹐､";
const LB_COLONS = ";:；：؛";
const LB_CLOSERS = ")]}）］】」』〉》〕»›”’\"";
const LB_STICK = ",.;:!?、。，．！？；：…؟";       // stay on the line of the bracket they follow

function lbIsSpace(ch) { return /\s/.test(ch); }

function lbDotEndsSentence(text, i, after, abbr) {
    const nextCh = text.charAt(after);
    if (/\p{Ll}/u.test(nextCh)) return false;                       // a small letter follows: same sentence
    const tail = text.slice(Math.max(0, i - 40), i);
    if (abbr.multi) {                                               // the first dot of z. B.  т. д.  e.g.
        const from = Math.max(0, i - 25), win = text.slice(from, i + 25);
        let m;
        abbr.multi.lastIndex = 0;
        while ((m = abbr.multi.exec(win)) !== null) {
            if (m[0].length === 0) { abbr.multi.lastIndex++; continue; }
            const st = from + m.index, en = st + m[0].length;
            if (st <= i && en > i + 1) return false;
        }
    }
    if (abbr.final && abbr.final.test(tail)) return /\p{Lu}/u.test(nextCh);
    if (abbr.always && abbr.always.test(tail)) return false;
    if (abbr.number && abbr.number.test(tail) &&
        /^(?:\d|[IVXLCDM]{2,}(?![\p{L}])|[ivxlcdm]{2,}(?![\p{L}]))/u.test(text.slice(after, after + 12))) return false;
    if (/(?<![\p{L}\p{N}])\p{L}(?:\.\p{L})+$/u.test(tail)) return false;       // U.S  Ph.D  e.g  т.д
    if (/(?<![\p{L}\p{N}])\p{Lu}$/u.test(tail)) return false;                  // an initial: J. K. Rowling
    if (abbr.ordinal && /(?<![\p{L}\p{N}])\d{1,3}$/u.test(tail)) return false; // German: am 3. Oktober
    return true;
}

// Where the new lines go, as a list of { start, end, indent }: the text from start to end
// (spaces only) is dropped and a new line begins at end.
function lbPlan(text, prefix, o) {
    const n = text.length;
    if (!n) return [];
    const cjk = prefix === "ja" || prefix === "zh" || prefix === "ko";
    const abbr = lbAbbrFor(prefix);

    // 1. Which brackets and quotes are really pairs. A lone one (no partner) is just a character.
    const closeOf = new Array(n).fill(-1);
    const openerOf = new Array(n).fill(-1);
    const isCloser = new Array(n).fill(false);
    const stack = [];
    for (let i = 0; i < n; i++) {
        const c = text.charAt(i);
        let closed = false;
        for (let s = stack.length - 1; s >= 0; s--) {
            if (LB_OPEN[stack[s].c].indexOf(c) !== -1) {
                closeOf[stack[s].i] = i; openerOf[i] = stack[s].i; isCloser[i] = true; stack.length = s; closed = true; break;
            }
        }
        if (!closed && LB_OPEN[c]) stack.push({ c: c, i: i });
    }
    const straight = [];
    for (let i = 0; i < n; i++) if (text.charAt(i) === "\"") straight.push(i);
    if (straight.length % 2 === 0) {
        for (let q = 0; q < straight.length; q += 2) { closeOf[straight[q]] = straight[q + 1]; isCloser[straight[q + 1]] = true; }
    }
    const inAny = new Array(n + 1).fill(0), inRound = new Array(n + 1).fill(0);
    for (let i = 0; i < n; i++) {
        if (closeOf[i] < 0) continue;
        inAny[i + 1] += 1; inAny[closeOf[i]] -= 1;
        if (LB_ROUND.indexOf(text.charAt(i)) !== -1) { inRound[i + 1] += 1; inRound[closeOf[i]] -= 1; }
    }
    for (let i = 1; i <= n; i++) { inAny[i] += inAny[i - 1]; inRound[i] += inRound[i - 1]; }
    // after this inAny[i] > 0 means the character at i sits between a pair (the brackets themselves excluded)

    const events = [];
    function skipSpaces(k) { while (k < n && lbIsSpace(text.charAt(k))) k++; return k; }
    function endOfCloserRun(k) { while (k < n && LB_CLOSERS.indexOf(text.charAt(k)) !== -1) k++; return k; }

    let i = 0;
    while (i < n) {
        const c = text.charAt(i);

        // sentences
        if (o.sentence && LB_MARK_CHARS.indexOf(c) !== -1) {
            let j = i;
            while (j < n && LB_MARK_CHARS.indexOf(text.charAt(j)) !== -1) j++;
            let k = j;
            let allowed = true;
            if (inAny[i] > 0) {
                allowed = false;
                if (!cjk) {                                         // "Go." Then he left.   (Fig. 2.) Next
                    let m = j;
                    while (m < n && isCloser[m]) m++;
                    if (m > j && (m >= n || inAny[m] === 0)) { k = m; allowed = true; }
                }
            }
            if (allowed) {
                const after = skipSpaces(k);
                if (after < n) {
                    const gap = after > k;
                    const first = c;
                    let brk = false;
                    if (LB_CJK_MARKS.indexOf(first) !== -1) {
                        brk = true;
                    } else if (first === "!" || first === "?" || first === "؟") {
                        brk = cjk ? !/[a-z]/.test(text.charAt(after)) : (gap && !/\p{Ll}/u.test(text.charAt(after)));
                    } else if (gap) {                                // "." or an ellipsis
                        if (first === "." && j - i === 1) brk = lbDotEndsSentence(text, i, after, abbr);
                        else brk = !/\p{Ll}/u.test(text.charAt(after));
                    }
                    if (brk) events.push({ start: k, end: after, indent: false });
                }
            }
            i = Math.max(j, k);
            continue;
        }

        // commas and colons / semicolons
        const isComma = o.comma && LB_COMMAS.indexOf(c) !== -1;
        const isColon = o.semi && LB_COLONS.indexOf(c) !== -1;
        if (isComma || isColon) {
            const ascii = c.charCodeAt(0) < 128;
            let ok = !(o.bracket && inRound[i] > 0);                // inside ( ) a bracket line stays whole
            let k = i + 1;
            if (ok && ascii) ok = k < n && lbIsSpace(text.charAt(k));   // 1,000  10:30  a:b stay whole
            if (ok) {
                k = endOfCloserRun(k);
                const after = skipSpaces(k);
                if (after < n) events.push({ start: k, end: after, indent: true });
            }
            i++;
            continue;
        }

        // the closing 」 or 』 of an outermost quotation: the rest of the sentence goes on a new line
        if (o.quote && (c === "」" || c === "』") && openerOf[i] >= 0 && inAny[openerOf[i]] === 0 && !(o.bracket && inRound[i] > 0)) {
            let k = i + 1;
            while (k < n && LB_STICK.indexOf(text.charAt(k)) !== -1) k++;           // a 、 or 。 right after it stays on its line
            k = endOfCloserRun(k);
            const after = skipSpaces(k);
            if (after < n) events.push({ start: k, end: after, indent: true });
            i++;
            continue;
        }

        // brackets
        if (o.bracket && LB_ROUND.indexOf(c) !== -1 && closeOf[i] > i && inRound[i] === 0) {
            let p = i;
            while (p > 0 && lbIsSpace(text.charAt(p - 1))) p--;
            if (p > 0) events.push({ start: p, end: i, indent: true });
            let k = closeOf[i] + 1;
            while (k < n && LB_STICK.indexOf(text.charAt(k)) !== -1) k++;
            k = endOfCloserRun(k);
            const after = skipSpaces(k);
            if (after < n) events.push({ start: k, end: after, indent: true });
            i++;
            continue;
        }
        i++;
    }

    // Put them in order, join the ones that overlap (a sentence line wins over an indent), and
    // drop any that would leave an empty line.
    events.sort(function(a, b) { return a.start - b.start || a.end - b.end; });
    const merged = [];
    events.forEach(function(e) {
        const last = merged[merged.length - 1];
        if (last && e.start <= last.end) {
            last.end = Math.max(last.end, e.end);
            last.indent = last.indent && e.indent;
        } else merged.push({ start: e.start, end: e.end, indent: e.indent });
    });
    const out = [];
    let lineStart = 0;
    merged.forEach(function(e) {
        if (e.end >= n) return;
        if (!text.slice(lineStart, e.start).trim()) return;
        out.push(e);
        lineStart = e.end;
    });
    return out;
}

// Cuts the lines into text that is already coloured (HTML), counting characters the same way
// as the plain text does. If the two do not agree, the text is returned as it was.
function lbApply(html, events, rawLength) {
    if (!events.length) return html;
    const tokens = html.match(/<[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|[\s\S]/g) || [];
    const stack = [];
    let out = '<span class="lb">';
    let off = 0, ei = 0, skipUntil = 0;
    for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        const closingTag = tok.charAt(0) === "<" && tok.charAt(1) === "/";
        while (!closingTag && ei < events.length && off === events[ei].start) {       // (a closing tag is finished first)
            const e = events[ei++];
            let closing = "", reopening = "";
            for (let s = stack.length - 1; s >= 0; s--) closing += "</" + stack[s].name + ">";
            for (let s = 0; s < stack.length; s++) reopening += stack[s].tag;
            out += closing + "</span>" + '<span class="lb' + (e.indent ? " lb-in" : "") + '">' + reopening;
            skipUntil = e.end;
        }
        if (tok.charAt(0) === "<") {
            const m = /^<(\/?)([a-zA-Z0-9]+)/.exec(tok);
            if (m && !/\/>$/.test(tok) && !/^(br|img|hr|wbr)$/i.test(m[2])) {
                if (m[1]) stack.pop(); else stack.push({ name: m[2], tag: tok });
            }
            out += tok;
            continue;
        }
        if (off < skipUntil) { off++; continue; }
        out += tok;
        off++;
    }
    if (off !== rawLength) return html;
    return out + "</span>";
}

// Plain lines, for the tests: [{ t: "text", indent: false }, ...]
function lbLines(text, prefix, o) {
    const events = lbPlan(text, prefix, o);
    const lines = [];
    let from = 0, indent = false;
    events.forEach(function(e) {
        lines.push({ t: text.slice(from, e.start), indent: indent });
        from = e.end; indent = e.indent;
    });
    lines.push({ t: text.slice(from), indent: indent });
    return lines;
}

// ── Line breaks: the switches, the pop-up and the saved choices ───────────
const lineBreaks = {
    sentence: localStorage.getItem("lbSentence") === "true",
    comma: localStorage.getItem("lbComma") === "true",
    semi: localStorage.getItem("lbSemi") === "true",
    bracket: localStorage.getItem("lbBracket") === "true",
    quote: localStorage.getItem("lbQuote") === "true",
    indent: 1,
    langs: ["ja", "ru"]                       // the languages that get the lines (Japanese and Russian to start with)
};
(function loadLineBreakChoices() {
    localStorage.removeItem("lbIndent");      // the old key: it saved 2 whenever any switch was touched
    const saved = parseFloat(localStorage.getItem("lbIndentEm"));
    if (!isNaN(saved) && saved >= 0 && saved <= 4) lineBreaks.indent = saved;
    try {
        const langs = JSON.parse(localStorage.getItem("lbLanguages"));
        if (Array.isArray(langs)) lineBreaks.langs = langs.filter(function(id) { return LB_LANGS.some(function(l) { return l.id === id; }); });
    } catch (e) { /* keep the default */ }
})();

function lbAnyOn() { return lineBreaks.sentence || lineBreaks.comma || lineBreaks.semi || lineBreaks.bracket || lineBreaks.quote; }
function lbLanguageId(prefix) {
    return LB_LANGS.some(function(l) { return l.id === prefix && l.id !== "other"; }) ? prefix : "other";
}
// The one call the screens use: html is the text already coloured, raw is the same text plain.
function breakLines(html, raw, code) {
    if (!lbAnyOn() || !raw) return html;
    const prefix = languagePrefix(code);
    if (!prefix || lineBreaks.langs.indexOf(lbLanguageId(prefix)) === -1) return html;
    return lbApply(html, lbPlan(raw, prefix, lineBreaks), raw.length);
}
function applyLineBreakIndent() {
    document.documentElement.style.setProperty("--lb-indent", lineBreaks.indent + "em");
}
applyLineBreakIndent();

const linebreakPanel = document.getElementById("linebreak-panel");
const linebreakOpenButton = document.getElementById("linebreak-open");
const linebreakSummary = document.getElementById("linebreak-summary");
const linebreakIndentSlider = document.getElementById("linebreak-indent");
const linebreakIndentValue = document.getElementById("linebreak-indent-value");
const LB_SWITCHES = [
    { key: "sentence", id: "linebreak-sentence", store: "lbSentence", name: "Sentences" },
    { key: "comma", id: "linebreak-comma", store: "lbComma", name: "Commas" },
    { key: "semi", id: "linebreak-semi", store: "lbSemi", name: "Colons and semicolons" },
    { key: "bracket", id: "linebreak-bracket", store: "lbBracket", name: "Brackets" },
    { key: "quote", id: "linebreak-quote", store: "lbQuote", name: "Quotes" }
];
const LB_SAMPLES = [
    { id: "ja", name: "Japanese", text: "私は猫を見ました。「今日は、雨でしたね。」と彼は言った（本当です）。次の日も雨でした。" },
    { id: "ru", name: "Russian", text: "Мы приехали в Москву (в 1990 г.), а потом, как и планировали, поехали дальше: сначала в Тверь, затем в Новгород и т. д. На следующий день шёл дождь; мы остались дома." },
    { id: "en", name: "English", text: "See Fig. 3 for details. Dr. Smith agreed, but only in part (he said so twice). The U.S. team left at 5 p.m. Friday." }
];
(function buildLinebreakLanguageRows() {
    const box = document.getElementById("linebreak-langs");
    LB_LANGS.forEach(function(l) {
        const row = document.createElement("label");
        row.className = "toggle-row";
        row.innerHTML = '<div class="toggle-label"><div class="toggle-title">' + escapeHtml(l.name) + "</div></div>" +
            '<input type="checkbox" id="linebreak-lang-' + l.id + '" class="switch">';
        box.appendChild(row);
    });
})();
function syncLinebreakControls() {
    LB_SWITCHES.forEach(function(s) { document.getElementById(s.id).checked = lineBreaks[s.key]; });
    LB_LANGS.forEach(function(l) { document.getElementById("linebreak-lang-" + l.id).checked = lineBreaks.langs.indexOf(l.id) !== -1; });
    linebreakIndentSlider.value = String(lineBreaks.indent);
}
function updateLinebreakPanel() {
    linebreakIndentValue.textContent = lineBreaks.indent.toFixed(1) + " em";
    LB_SAMPLES.forEach(function(sample) {
        const box = document.getElementById("linebreak-sample-" + sample.id);
        box.innerHTML = lbApply(escapeHtml(sample.text), lbPlan(sample.text, sample.id, lineBreaks), sample.text.length);
    });
    const on = LB_SWITCHES.filter(function(s) { return lineBreaks[s.key]; }).map(function(s) { return s.name.toLowerCase(); });
    let text = "Off";
    if (on.length) {
        text = on.join(", ");
        text = text.charAt(0).toUpperCase() + text.slice(1) + " on";
        if (!lineBreaks.langs.length) text = "No language ticked";
    }
    linebreakSummary.textContent = text;
}
function onLinebreakChange() {
    LB_SWITCHES.forEach(function(s) {
        lineBreaks[s.key] = document.getElementById(s.id).checked;
        localStorage.setItem(s.store, lineBreaks[s.key]);
    });
    lineBreaks.langs = LB_LANGS.filter(function(l) { return document.getElementById("linebreak-lang-" + l.id).checked; })
        .map(function(l) { return l.id; });
    localStorage.setItem("lbLanguages", JSON.stringify(lineBreaks.langs));
    updateLinebreakPanel();
    if (!readerScreen.hidden) displayPage();
}
// The indent is saved only when the slider itself is moved, so a new default reaches everyone who never moved it.
function onLinebreakIndent() {
    lineBreaks.indent = parseFloat(linebreakIndentSlider.value);
    localStorage.setItem("lbIndentEm", String(lineBreaks.indent));
    applyLineBreakIndent();
    updateLinebreakPanel();
    if (!readerScreen.hidden) displayPage();
}
function resetLineBreaks() {
    lineBreaks.sentence = lineBreaks.comma = lineBreaks.semi = lineBreaks.bracket = lineBreaks.quote = false;
    lineBreaks.indent = 1;
    lineBreaks.langs = ["ja", "ru"];
    syncLinebreakControls();
    applyLineBreakIndent();
    updateLinebreakPanel();
}
linebreakOpenButton.addEventListener("click", function() {
    linebreakPanel.hidden = false;
    updateLinebreakPanel();
    document.getElementById("linebreak-body").scrollTop = 0;
});
function closeLinebreakPanel() { linebreakPanel.hidden = true; }
document.getElementById("linebreak-close").addEventListener("click", closeLinebreakPanel);
document.getElementById("linebreak-done").addEventListener("click", closeLinebreakPanel);
linebreakPanel.addEventListener("click", function(event) { if (event.target === linebreakPanel) closeLinebreakPanel(); });
linebreakPanel.addEventListener("change", onLinebreakChange);
linebreakIndentSlider.addEventListener("input", onLinebreakIndent);
syncLinebreakControls();
updateLinebreakPanel();


// Third mode (the optional third spreadsheet column: romanised text, notes).
// An existing choice saved under its old name, "blankModeEnabled", carries over.
const thirdModeCheckbox = document.getElementById("third-mode-enabled");
let thirdModeEnabled = (localStorage.getItem("thirdModeEnabled") ??
                        localStorage.getItem("blankModeEnabled")) !== "false";
thirdModeCheckbox.checked = thirdModeEnabled;
thirdModeCheckbox.addEventListener("change", function() {
    thirdModeEnabled = thirdModeCheckbox.checked;
    localStorage.setItem("thirdModeEnabled", thirdModeEnabled);
    if (!thirdModeEnabled && displayMode === 0) displayMode = 1;
    if (!readerScreen.hidden) {
        paginateReadingUnits();          // the third view changes how much fits on a page
        displayPage();
    }
});

// Tap starts TTS
const tapStartsTtsCheckbox = document.getElementById("tap-starts-tts");
let tapStartsTts = localStorage.getItem("tapStartsTts") === "true";
tapStartsTtsCheckbox.checked = tapStartsTts;
tapStartsTtsCheckbox.addEventListener("change", function() {
    tapStartsTts = tapStartsTtsCheckbox.checked;
    localStorage.setItem("tapStartsTts", tapStartsTts);
});

// Continue TTS on page turn
const continueTtsOnPageTurnCheckbox = document.getElementById("continue-tts-on-page-turn");
let continueTtsOnPageTurn = localStorage.getItem("continueTtsOnPageTurn") === "true";
continueTtsOnPageTurnCheckbox.checked = continueTtsOnPageTurn;
continueTtsOnPageTurnCheckbox.addEventListener("change", function() {
    continueTtsOnPageTurn = continueTtsOnPageTurnCheckbox.checked;
    localStorage.setItem("continueTtsOnPageTurn", continueTtsOnPageTurn);
});

// When speech reaches the end of a lesson: show the end card (default),
// or carry straight on into the next lesson.
const autoNextLessonCheckbox = document.getElementById("auto-next-lesson");
let autoNextLesson = localStorage.getItem("autoNextLesson") === "true";
autoNextLessonCheckbox.checked = autoNextLesson;
autoNextLessonCheckbox.addEventListener("change", function() {
    autoNextLesson = autoNextLessonCheckbox.checked;
    localStorage.setItem("autoNextLesson", autoNextLesson);
});

// Which lessons count as "next": only ones in the same language (default), or any.
const nextSameLanguageCheckbox = document.getElementById("next-same-language");
let nextSameLanguage = localStorage.getItem("nextSameLanguage") !== "false";
nextSameLanguageCheckbox.checked = nextSameLanguage;
nextSameLanguageCheckbox.addEventListener("change", function() {
    nextSameLanguage = nextSameLanguageCheckbox.checked;
    localStorage.setItem("nextSameLanguage", nextSameLanguage);
    if (!readerScreen.hidden) displayPage();      // the end card may offer a different lesson now
});

// Follow my place when switching language
const followTogetherCheckbox = document.getElementById("follow-together");
let followTogether = localStorage.getItem("followTogether") !== "false";
followTogetherCheckbox.checked = followTogether;
followTogetherCheckbox.addEventListener("change", function() {
    followTogether = followTogetherCheckbox.checked;
    localStorage.setItem("followTogether", followTogether);
});

// Reading pattern: what is spoken for each sentence.
//   normal   = the L2 sentence only (the way the app has always worked)
//   l1-only  = the L1 sentence only (no gap)
//   l1-l2    = L1, a gap for you to say it aloud, then L2
//   l2-l1    = L2, a gap, then L1
//   l2-l1-l2 = L2, a gap, then L1, then L2 again
//   l1-l2-l1 = L1, a gap, then L2, then L1 again
// One setting for the whole app. "Gap length" only matters for the patterns with a gap.
const readingPatternSelect = document.getElementById("reading-pattern");
const gapRow = document.getElementById("gap-row");
const gapSlider = document.getElementById("gap-seconds");
const gapValue = document.getElementById("gap-seconds-value");
const READING_PATTERNS = ["normal", "l1-only", "l1-l2", "l2-l1", "l2-l1-l2", "l1-l2-l1"];
let readingPattern = READING_PATTERNS.includes(localStorage.getItem("readingPattern"))
    ? localStorage.getItem("readingPattern") : "normal";
let gapSeconds = parseFloat(localStorage.getItem("gapSeconds"));
if (isNaN(gapSeconds)) gapSeconds = 3;
gapSeconds = Math.min(8, Math.max(1, gapSeconds));

function showGap(value) {
    gapSeconds = value;
    gapSlider.value = value;
    gapValue.textContent = value.toFixed(1) + " s";
}

function showPatternSettings() {
    readingPatternSelect.value = readingPattern;
    gapRow.hidden = (readingPattern === "normal" || readingPattern === "l1-only");   // no gap in these two
}

showGap(gapSeconds);
showPatternSettings();

readingPatternSelect.addEventListener("change", function() {
    readingPattern = READING_PATTERNS.includes(readingPatternSelect.value)
        ? readingPatternSelect.value : "normal";
    savePatternValue("pattern", readingPattern);
    showPatternSettings();
});

gapSlider.addEventListener("input", function() {
    showGap(parseFloat(gapSlider.value));
    savePatternValue("gap", gapSeconds);
});

// Pause between sentences: extra waiting time after each sentence, in every
// mode (Normal too). 0 means none, which keeps Normal exactly as it was.
// For quizzes: question, pause, answer.
const pauseSlider = document.getElementById("sentence-pause");
const pauseValue = document.getElementById("sentence-pause-value");
let sentencePauseSeconds = parseFloat(localStorage.getItem("sentencePause"));
if (isNaN(sentencePauseSeconds)) sentencePauseSeconds = 0;
sentencePauseSeconds = Math.min(10, Math.max(0, sentencePauseSeconds));

function showSentencePause(value) {
    sentencePauseSeconds = value;
    pauseSlider.value = value;
    pauseValue.textContent = value.toFixed(1) + " s";
}

showSentencePause(sentencePauseSeconds);

pauseSlider.addEventListener("input", function() {
    showSentencePause(parseFloat(pauseSlider.value));
    savePatternValue("pause", sentencePauseSeconds);
});

// ═══════════════════════════════════════════════════════════════
//  READING PATTERN REMEMBERED PER LESSON
// ═══════════════════════════════════════════════════════════════
// The reading pattern, the gap length and the pause between sentences normally belong to the whole
// app (the "shared" values). A lesson can instead keep its own three values: switch on "Remember for
// this lesson" in Settings. While that lesson is open, the three controls show and change ITS values;
// with the switch off, or on the home screen, they show and change the shared ones.
// A lesson's own values are kept apart from the lesson, like bookmarks and passed marks.

const patternLessonCheckbox = document.getElementById("pattern-per-lesson");
const patternLessonHint = document.getElementById("pattern-lesson-hint");
const patternOwnChip = document.getElementById("pattern-own-chip");
const SHARED_PATTERN_KEYS = { pattern: "readingPattern", gap: "gapSeconds", pause: "sentencePause" };
let patternWritesToShared = false;      // true only while "Reset to defaults" runs

function lessonPatternKey(lessonId) { return "switchreader-pat-" + lessonId; }

// Anything missing or out of range falls back to the app's defaults.
function cleanPatternValues(source) {
    const v = (source && typeof source === "object") ? source : {};
    const gap = (typeof v.gap === "number" && !isNaN(v.gap)) ? v.gap : 3;
    const pause = (typeof v.pause === "number" && !isNaN(v.pause)) ? v.pause : 0;
    return {
        pattern: READING_PATTERNS.includes(v.pattern) ? v.pattern : "normal",
        gap: Math.min(8, Math.max(1, gap)),
        pause: Math.min(10, Math.max(0, pause))
    };
}

// null when the lesson has no values of its own
function loadLessonPattern(lessonId) {
    try {
        const stored = JSON.parse(localStorage.getItem(lessonPatternKey(lessonId)) || "null");
        return stored ? cleanPatternValues(stored) : null;
    } catch (e) {
        return null;
    }
}

// Returns false if the phone's storage is full.
function saveLessonPattern(lessonId, values) {
    try {
        localStorage.setItem(lessonPatternKey(lessonId), JSON.stringify(Object.assign({ v: 1 }, cleanPatternValues(values))));
        return true;
    } catch (e) {
        return false;
    }
}

function clearLessonPattern(lessonId) {
    try { localStorage.removeItem(lessonPatternKey(lessonId)); } catch (e) {}
}

function sharedPatternValues() {
    return cleanPatternValues({
        pattern: localStorage.getItem(SHARED_PATTERN_KEYS.pattern),
        gap: parseFloat(localStorage.getItem(SHARED_PATTERN_KEYS.gap)),
        pause: parseFloat(localStorage.getItem(SHARED_PATTERN_KEYS.pause))
    });
}

function showPatternValues(values) {
    readingPattern = values.pattern;
    showGap(values.gap);
    showSentencePause(values.pause);
    showPatternSettings();
}

// Called when the pattern, gap or pause control changes: save to the open lesson if it has
// its own values, otherwise to the shared ones.
function savePatternValue(field, value) {
    const own = (!patternWritesToShared && currentBook && currentBook.id) ? loadLessonPattern(currentBook.id) : null;
    if (own) {
        own[field] = value;
        saveLessonPattern(currentBook.id, own);
    } else {
        try { localStorage.setItem(SHARED_PATTERN_KEYS[field], value); } catch (e) {}
    }
}

function updatePatternLessonUi() {
    const lessonOpen = !!(currentBook && currentBook.id);
    const own = lessonOpen && !!loadLessonPattern(currentBook.id);
    patternLessonCheckbox.disabled = !lessonOpen;
    patternLessonCheckbox.checked = own;
    patternOwnChip.hidden = !own;
    patternLessonHint.textContent = lessonOpen
        ? "This lesson keeps its own reading pattern, gap and pause (for example an audiobook that stays L2 only). Other lessons use the shared setting."
        : "Open a lesson to use this.";
}

// Show the open lesson's own values if it has them, otherwise the shared ones.
// Runs whenever the open lesson changes (see updateSettingsAvailability).
function applyLessonPattern() {
    const own = (currentBook && currentBook.id) ? loadLessonPattern(currentBook.id) : null;
    showPatternValues(own || sharedPatternValues());
    updatePatternLessonUi();
}

patternLessonCheckbox.addEventListener("change", function() {
    if (!currentBook || !currentBook.id) {
        updatePatternLessonUi();
        return;
    }
    if (patternLessonCheckbox.checked) {
        // The lesson starts from whatever you are using now.
        const saved = saveLessonPattern(currentBook.id, { pattern: readingPattern, gap: gapSeconds, pause: sentencePauseSeconds });
        if (!saved) alert("This could not be saved because the device storage is full.");
    } else {
        clearLessonPattern(currentBook.id);       // back to the shared values
    }
    applyLessonPattern();
});

// Which Settings boxes are open is remembered between visits. The first time, every box is
// open except Advanced.
const SETTINGS_OPEN_KEY = "switchreader-settings-open";
(function() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SETTINGS_OPEN_KEY) || "{}") || {}; } catch (e) { saved = {}; }
    document.querySelectorAll("#settings-panel details.card-section[id]").forEach(function(box) {
        if (typeof saved[box.id] === "boolean") box.open = saved[box.id];
        box.addEventListener("toggle", function() {
            saved[box.id] = box.open;
            try { localStorage.setItem(SETTINGS_OPEN_KEY, JSON.stringify(saved)); } catch (e) {}
        });
    });
})();


// ═══════════════════════════════════════════════════════════════
//  EARBUD / HEADSET BUTTONS
// ═══════════════════════════════════════════════════════════════
// Phones only send earbud button presses to an app they think is a media
// player, and they do not count text-to-speech as media. So while a lesson
// is open (and the switch is on) we loop an inaudible 10-second sound and
// tell the phone "I am a media player" through the Media Session API.
// Earbud presses then arrive as play / pause / next / previous.

const earbudCheckbox = document.getElementById("earbud-buttons");
const earbudSkipSelect = document.getElementById("earbud-skip-unit");
let earbudButtons = localStorage.getItem("earbudButtons") === "true";          // off until the user switches it on
let earbudSkipUnit = localStorage.getItem("earbudSkipUnit") === "page" ? "page" : "sentence";
earbudCheckbox.checked = earbudButtons;
earbudSkipSelect.value = earbudSkipUnit;

// Earbud log lines carry a seconds stamp so gaps between presses are visible
function earbudLog(message) {
    ttsLog((Math.floor(performance.now() / 1000) % 1000) + "s " + message);
}
document.addEventListener("visibilitychange", function() {
    if (earbudButtons) earbudLog("earbud: page " + document.visibilityState);
});

// EXPERIMENT (build d). true  = the quiet sound plays only while reading, like a
// normal music player (so the phone's "playing / paused" matches what you hear).
// false = it plays the whole time a lesson is open (the earlier behaviour).
const EARBUD_SOUND_ONLY_WHILE_READING = true;

let earbudAudio = null;            // the silent looping sound (made the first time it is needed)
let earbudAudioWanted = false;     // true while we want it playing
let earbudHandlersSet = false;
const hasMediaSession = "mediaSession" in navigator;

// Builds 10 seconds of silence as a tiny sound file in memory, so there is
// no extra file to download or keep for offline use.
function makeSilentSoundUrl() {
    const rate = 8000;
    const count = rate * 10;
    const buffer = new ArrayBuffer(44 + count);
    const view = new DataView(buffer);
    const text = function(offset, s) {
        for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
    };
    text(0, "RIFF");  view.setUint32(4, 36 + count, true);
    text(8, "WAVE");  text(12, "fmt ");
    view.setUint32(16, 16, true);   view.setUint16(20, 1, true);   // plain sound data
    view.setUint16(22, 1, true);                                   // one channel
    view.setUint32(24, rate, true); view.setUint32(28, rate, true);
    view.setUint16(32, 1, true);    view.setUint16(34, 8, true);   // 8-bit
    text(36, "data"); view.setUint32(40, count, true);
    new Uint8Array(buffer, 44).fill(128);                          // 128 = silence
    return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

function ensureEarbudAudio() {
    if (earbudAudio) return earbudAudio;
    earbudAudio = new Audio(makeSilentSoundUrl());
    earbudAudio.loop = true;
    earbudAudio.addEventListener("play", function() { earbudLog("earbud: quiet sound started"); });
    // If the phone pauses the sound on its own (another app took over, for
    // example), try once to start it again so the buttons keep working.
    earbudAudio.addEventListener("pause", function() {
        earbudLog("earbud: quiet sound paused, wanted=" + earbudAudioWanted);
        if (!earbudAudioWanted) return;
        setTimeout(function() {
            if (earbudAudioWanted && earbudAudio.paused) {
                earbudAudio.play().catch(function(e) { ttsLog("earbud: restart failed " + e); });
            }
        }, 500);
    });
    return earbudAudio;
}

// The lesson the earbuds are working with: the open lesson, or the one being reviewed
function earbudContext() {
    return currentLessonId || (review ? review.lessonId : null);
}

// How earbud presses move through the lesson
function earbudSkip(direction) {
    if (review) { reviewEarbud(direction > 0 ? 2 : 3); return; }       // in Review: two presses / three presses
    const wasPlaying = isSpeaking && !ttsStopped;
    if (earbudSkipUnit === "page") {
        if (direction > 0) goToNextPage(); else goToPreviousPage();
        // Pressing a button while listening should keep the listening going
        if (wasPlaying && !isSpeaking && pages[currentPage] && !pages[currentPage].isEnd) startTts();
    } else {
        moveToSentence(direction);
    }
}

// One earbud press arrives as "play" or "pause" depending on what the phone
// believes is happening. Because the quiet sound is always playing, the phone
// may send "pause" even when reading is stopped. So both act as a toggle,
// based on what the app itself knows: reading -> stop, stopped -> start.
let lastEarbudToggleAt = 0;
function earbudToggle() {
    const now = performance.now();
    if (now - lastEarbudToggleAt < 500) {
        earbudLog("earbud: ignored a repeat press");
        return;
    }
    lastEarbudToggleAt = now;
    if (review) { reviewEarbud(1); return; }                            // in Review: one press
    ttsButton.click();           // the on-screen Play/Stop button already does exactly this
}

// Turns the quiet sound on or off (never when earbud buttons are off / no lesson is open)
function earbudSetSound(on) {
    if (!earbudButtons || !earbudContext()) return;
    earbudAudioWanted = on;
    const sound = ensureEarbudAudio();
    if (on) {
        sound.play().catch(function(e) { earbudLog("earbud: quiet sound blocked " + e); });
    } else if (!sound.paused) {
        sound.pause();
    }
}

function setMediaAction(name, action) {
    try {
        navigator.mediaSession.setActionHandler(name, action ? function() {
            earbudLog("earbud: " + name + " (reading=" + (isSpeaking && !ttsStopped) +
                      ", sound=" + (earbudAudio && !earbudAudio.paused ? "on" : "off") + ")");
            if (!earbudButtons || !earbudContext()) return;
            action();
        } : null);
    } catch (e) {
        ttsLog("earbud: " + name + " not supported here");
    }
}

function setEarbudHandlers(on) {
    if (!hasMediaSession || earbudHandlersSet === on) return;
    earbudHandlersSet = on;
    setMediaAction("play", on ? earbudToggle : null);
    setMediaAction("pause", on ? earbudToggle : null);
    setMediaAction("nexttrack", on ? function() { earbudSkip(1); } : null);
    setMediaAction("previoustrack", on ? function() { earbudSkip(-1); } : null);
}

// Called by setTtsButtonState: keep the phone's idea of playing / paused correct
function earbudShowState(state) {
    if (!hasMediaSession || !earbudButtons || !earbudContext()) return;
    if (review) return;                      // during a review the quiet sound stays on
    navigator.mediaSession.playbackState = (state === "stop") ? "playing" : "paused";
    if (EARBUD_SOUND_ONLY_WHILE_READING) earbudSetSound(state === "stop");
}

function earbudStart() {
    if (!earbudButtons || !earbudContext() || !hasMediaSession) return;
    setEarbudHandlers(true);
    earbudSetSound(review ? true : (EARBUD_SOUND_ONLY_WHILE_READING ? (isSpeaking && !ttsStopped) : true));
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: (library.find(l => l.id === earbudContext()) || {}).title || "SwitchReader",
            artist: "SwitchReader",
            album: currentBook ? currentBook.l2Name : "",
            artwork: [{ src: "web-app-manifest-512x512.png", sizes: "512x512", type: "image/png" }]
        });
    } catch (e) {}
    navigator.mediaSession.playbackState = (review || (isSpeaking && !ttsStopped)) ? "playing" : "paused";
}

function earbudStop() {
    earbudAudioWanted = false;
    if (earbudAudio && !earbudAudio.paused) earbudAudio.pause();
    if (hasMediaSession) {
        try { navigator.mediaSession.metadata = null; } catch (e) {}
        navigator.mediaSession.playbackState = "none";
    }
}

earbudCheckbox.addEventListener("change", function() {
    earbudButtons = earbudCheckbox.checked;
    localStorage.setItem("earbudButtons", earbudButtons);
    if (earbudButtons) {
        if (!hasMediaSession) ttsLog("earbud: this browser has no media session");
        earbudStart();            // this tap counts as the "user gesture" the phone wants
    } else {
        earbudStop();
        setEarbudHandlers(false);
    }
});

earbudSkipSelect.addEventListener("change", function() {
    earbudSkipUnit = earbudSkipSelect.value === "page" ? "page" : "sentence";
    localStorage.setItem("earbudSkipUnit", earbudSkipUnit);
});

// ═══════════════════════════════════════════════════════════════
//  TTS VOICES
// ═══════════════════════════════════════════════════════════════

let availableTtsVoices = [];
let selectedTtsVoiceURI = "";

function populateTtsVoices() {
    if (!currentBook) return;

    availableTtsVoices = window.speechSynthesis.getVoices();

    const languagePrefix = currentBook.l2Code.split("-")[0].toLowerCase();
    const matchingVoices = availableTtsVoices.filter(voice =>
        voice.lang.toLowerCase().split("-")[0] === languagePrefix
    );

    selectedTtsVoiceURI = localStorage.getItem(
        "ttsVoiceURI_" + currentBook.l2Code
    ) || "";

    ttsVoiceSelect.innerHTML = "";

    const automaticOption = document.createElement("option");
    automaticOption.value = "";
    automaticOption.textContent = "Automatic (default voice)";
    ttsVoiceSelect.appendChild(automaticOption);

    matchingVoices.sort((a, b) => {
        const preferred = currentBook.l2Code.toLowerCase();
        if (a.lang.toLowerCase() === preferred) return -1;
        if (b.lang.toLowerCase() === preferred) return 1;
        return a.name.localeCompare(b.name);
    });

    matchingVoices.forEach(voice => {
        const option = document.createElement("option");
        option.value = voice.voiceURI;
        option.textContent = `${voice.name} (${voice.lang})`;
        ttsVoiceSelect.appendChild(option);
    });

    if (selectedTtsVoiceURI &&
        matchingVoices.some(voice => voice.voiceURI === selectedTtsVoiceURI)) {
        ttsVoiceSelect.value = selectedTtsVoiceURI;
    } else {
        selectedTtsVoiceURI = "";
        ttsVoiceSelect.value = "";
    }
}

window.speechSynthesis.addEventListener("voiceschanged", populateTtsVoices);
populateTtsVoices();

ttsVoiceSelect.addEventListener("change", function() {
    selectedTtsVoiceURI = ttsVoiceSelect.value;
    if (currentBook) {
        localStorage.setItem("ttsVoiceURI_" + currentBook.l2Code, selectedTtsVoiceURI);
    }
});

// ═══════════════════════════════════════════════════════════════
//  RESET TO DEFAULTS
// ═══════════════════════════════════════════════════════════════
// Puts every setting back to how it was on first install. It never touches
// lessons, reading positions or the home-screen language filter.

document.getElementById("reset-settings-button").addEventListener("click", function() {
    if (!confirm("Put all settings back to their defaults?\n\n" +
                 "Your lessons and reading positions are not affected.")) return;

    const setSlider = function(slider, value) {
        slider.value = value;
        slider.dispatchEvent(new Event("input"));
    };
    const setSwitch = function(box, on) {
        box.checked = on;
        box.dispatchEvent(new Event("change"));
    };

    setSwitch(perLanguageCheckbox, false);   // first, so the sliders below reset the shared set
    setSlider(ttsSpeedSlider, "1.0");
    setSlider(ttsSpeedL1Slider, "1.0");
    setSlider(fontSizeSlider, "22");
    setSlider(lineSpacingSlider, "150");
    setSwitch(ttsHighlightCheckbox, true);
    setSwitch(japaneseHighlightCheckbox, false);
    setSwitch(russianItalicsCheckbox, false);
    setSwitch(russianColourCheckbox, false);
    setSwitch(russianFriendsCheckbox, true);
    setSwitch(russianFalseCheckbox, true);
    setSwitch(russianShiftingCheckbox, true);
    setSwitch(russianSignsCheckbox, true);
    setSwitch(russianItalicFocusCheckbox, false);
    setSwitch(russianItalicBigCheckbox, true);
    setSwitch(russianItalicSmallCheckbox, true);
    setSwitch(russianItalicUprightCheckbox, false);
    resetLineBreaks();
    russianESelect.value = "shifting";
    russianESelect.dispatchEvent(new Event("change"));
    [spanishColour, italianColour, portugueseColour, frenchColour, germanColour, koreanColour, englishColour].forEach(function(lang) {
        setSwitch(lang.master, false);
        lang.groups.forEach(function(group) { setSwitch(group.box, group.on); });
    });
    updateColourPanel();
    setSwitch(tapStartsTtsCheckbox, false);
    setSwitch(continueTtsOnPageTurnCheckbox, false);
    setSwitch(autoNextLessonCheckbox, false);
    setSwitch(nextSameLanguageCheckbox, true);
    setSwitch(thirdModeCheckbox, true);
    setSwitch(followTogetherCheckbox, true);
    patternWritesToShared = true;         // reset the SHARED pattern, not the open lesson's own
    readingPatternSelect.value = "normal";
    readingPatternSelect.dispatchEvent(new Event("change"));
    setSlider(gapSlider, "3");
    setSlider(pauseSlider, "0");
    patternWritesToShared = false;
    setSwitch(document.getElementById("show-debug-log"), false);
    setSwitch(earbudCheckbox, false);
    earbudSkipSelect.value = "sentence";
    earbudSkipSelect.dispatchEvent(new Event("change"));
    resetReviewSettings();
    counterRows = false;

    // Voices: back to Automatic for every language
    selectedTtsVoiceURI = "";
    ttsVoiceSelect.value = "";

    // The controls above saved their default values as they changed.
    // Forget those saved copies so the app starts from its built-in defaults.
    [
        "switchreader-font-size", "switchreader-line-spacing", "ttsSpeed", "ttsSpeedL1",
        "ttsHighlightEnabled", "tapStartsTts", "continueTtsOnPageTurn",
        "autoNextLesson", "nextSameLanguage", "thirdModeEnabled",
        "blankModeEnabled", "followTogether", "showDebugLog",
        "perLanguageSettings", LANG_SETTINGS_KEY,
        "earbudButtons", "earbudSkipUnit",
        "readingPattern", "gapSeconds", "sentencePause",
        "japaneseHighlight", "russianItalics", "russianColour",
        "russianColourFriends", "russianColourFalse", "russianColourShifting", "russianColourSigns",
        "russianColourE", "russianColourEGroup",
        "lbSentence", "lbComma", "lbSemi", "lbBracket", "lbQuote", "lbIndent", "lbIndentEm", "lbLanguages",
        "russianItalicFocus", "russianItalicBig", "russianItalicSmall", "russianItalicUpright",
        "repeatOrder", "repeatTimes", "switchreader-counter"
    ].forEach(function(key) { localStorage.removeItem(key); });
    [spanishColour, italianColour, portugueseColour, frenchColour, germanColour, koreanColour, englishColour].forEach(function(lang) {
        localStorage.removeItem(lang.masterKey);
        lang.groups.forEach(function(group) { localStorage.removeItem(group.key); });
    });
    Object.keys(localStorage)
        .filter(function(key) { return key.startsWith("ttsVoiceURI_"); })
        .forEach(function(key) { localStorage.removeItem(key); });
    applyLessonPattern();                 // an open lesson that has its own pattern keeps it
});

// ═══════════════════════════════════════════════════════════════
//  SCREEN SWITCHING
// ═══════════════════════════════════════════════════════════════

function showHomeScreen() {
    reviewScreen.hidden = true;
    readerScreen.hidden = true;
    homeScreen.hidden = false;
    document.body.classList.add("on-home");
    applyLanguageSettings(false);
    updateSettingsAvailability();
    renderLibrary();
}

function showReaderScreen() {
    reviewScreen.hidden = true;
    homeScreen.hidden = true;
    readerScreen.hidden = false;
    document.body.classList.remove("on-home");
}

// ═══════════════════════════════════════════════════════════════
//  MODALS
// ═══════════════════════════════════════════════════════════════

function closeAllModals() {
    settingsPanel.hidden = true;
    importPanel.hidden = true;
    gotoPanel.hidden = true;
    languagesPanel.hidden = true;
    colourPanel.hidden = true;
    linebreakPanel.hidden = true;
    repeatPanel.hidden = true;
    searchPanel.hidden = true;
    lessonMenuPanel.hidden = true;
    reviewPanel.hidden = true;
    bookmarksPanel.hidden = true;
    lessonChangePanel.hidden = true;
    groupEditPanel.hidden = true;
    languagePickerPanel.hidden = true;
    messagePanel.hidden = true;
}

function toggleSettings() {
    // If it's already open, close it. Otherwise, open it and close import.
    if (!settingsPanel.hidden) {
        settingsPanel.hidden = true;
    } else {
        settingsPanel.hidden = false;
        importPanel.hidden = true;
        refreshOfflineStatus();
    }
}

homeSettingsToggle.addEventListener("click", toggleSettings);
settingsToggle.addEventListener("click", toggleSettings);

// ═══════════════════════════════════════════════════════════════
//  LIBRARY RENDERING
// ═══════════════════════════════════════════════════════════════

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    }[c]));
}

// ── Languages: colours, flags and names ───────────────────────────
// Colours follow The Polyglot Gym hub. They are used on the home screen only
// (sections, cards, progress bars) and never on the reading text.
const LANGUAGE_INFO = {
    ru: { name: "Russian",    color: "#ff4757", soft: "rgba(255, 71, 87, 0.16)" },
    es: { name: "Spanish",    color: "#f59e0b", soft: "rgba(245, 158, 11, 0.16)" },
    ja: { name: "Japanese",   color: "#06b6d4", soft: "rgba(6, 182, 212, 0.16)" },
    it: { name: "Italian",    color: "#22c55e", soft: "rgba(34, 197, 94, 0.16)" },
    pt: { name: "Portuguese", color: "#eab308", soft: "rgba(234, 179, 8, 0.16)" },
    fr: { name: "French",     color: "#3b82f6", soft: "rgba(59, 130, 246, 0.16)" },
    en: { name: "English",    color: "#a855f7", soft: "rgba(168, 85, 247, 0.16)" },
    // Lessons imported with the type "Other" (quizzes, revision, anything that is not a
    // language lesson) form a group of their own, whatever language they are in.
    other: { name: "Other",    color: "#94a3b8", soft: "rgba(148, 163, 184, 0.16)" }
};
const LANGUAGE_ORDER = ["ru", "es", "ja", "it", "pt", "fr", "en", "other"];
const FLAG_CLASS = {
    "ru-RU": "flag-ru", "es-ES": "flag-es", "ja-JP": "flag-ja", "it-IT": "flag-it",
    "fr-FR": "flag-fr", "pt-PT": "flag-pt", "pt-BR": "flag-br",
    "en-GB": "flag-gb", "en-US": "flag-us", "ko-KR": "flag-ko"
};

function languagePrefix(code) {
    return (code || "").split("-")[0].toLowerCase();
}

// ═══════════════════════════════════════════════════════════════
//  GROUPS: LANGUAGES YOU ADD, CATEGORIES, ORDER, NAMES AND COLOURS
// ═══════════════════════════════════════════════════════════════
// Every lesson sits in exactly ONE group on the home screen:
//   - a language lesson sits under its language (the L2 language, e.g. "es")
//   - an "Other" lesson sits under its category ("cat:<id>"), or under "other" if it has none
// Each group has a chip on the bar: languages first, a thin divider, then categories.
// What you add or change is kept in four small lists (apart from the lessons themselves):
//   custom languages, categories, renamed/recoloured built-in groups, and the order of the chips.

const BUILT_IN_LANGUAGE_PREFIXES = new Set(Object.keys(LANGUAGE_INFO));

const CUSTOM_LANGUAGES_KEY = "switchreader-custom-languages";   // [{ code, name, color }]
const CATEGORIES_KEY = "switchreader-categories";               // [{ id, name, color, l2Code, l1Code }]
const GROUP_STYLES_KEY = "switchreader-group-styles";           // { "ru": { name, color }, "other": { ... } }
const GROUP_ORDER_KEY = "switchreader-group-order";             // ["ru", "es", "cat:c_1", ...]

const COLOUR_CHOICES = ["#ff4757", "#f59e0b", "#eab308", "#22c55e", "#06b6d4", "#3b82f6",
                        "#a855f7", "#ec4899", "#f97316", "#14b8a6", "#84cc16", "#94a3b8"];
const MORE_LANGUAGES = "__more__";        // the "More languages..." entry at the end of a language list
const NEW_CATEGORY = "__new__";           // the "New category..." entry at the end of a category list

let customLanguages = [];
let categories = [];
let groupStyles = {};
let groupOrder = [];

function readJsonList(key) {
    try {
        const value = JSON.parse(localStorage.getItem(key) || "null");
        return value;
    } catch (e) {
        return null;
    }
}

// Returns false if the phone's storage is full.
function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
}

function softOf(hex) {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    if (!m) return "rgba(148, 163, 184, 0.16)";
    return "rgba(" + parseInt(m[1], 16) + ", " + parseInt(m[2], 16) + ", " + parseInt(m[3], 16) + ", 0.16)";
}

function cleanColour(value) {
    return /^#[0-9a-f]{6}$/i.test(value || "") ? value.toLowerCase() : "#94a3b8";
}

function cleanCategory(c) {
    if (!c || typeof c.id !== "string" || c.id === "" || c.id.length > 60 || typeof c.name !== "string" || c.name.trim() === "") return null;
    return {
        id: c.id,
        name: c.name.replace(/\s+/g, " ").trim().slice(0, 40),
        color: cleanColour(c.color),
        l2Code: (typeof c.l2Code === "string" && c.l2Code) ? c.l2Code : "en-GB",
        l1Code: (typeof c.l1Code === "string" && c.l1Code) ? c.l1Code : "en-GB"
    };
}

function cleanCustomLanguage(l) {
    if (!l || typeof l.code !== "string" || typeof l.name !== "string" || l.name.trim() === "") return null;
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l.code)) return null;
    return { code: normaliseLanguageCode(l.code), name: l.name.replace(/\s+/g, " ").trim().slice(0, 40), color: cleanColour(l.color) };
}

// "de-de" -> "de-DE", "ZH-hant-tw" -> "zh-Hant-TW"
function normaliseLanguageCode(code) {
    return code.trim().split("-").map(function(part, i) {
        if (i === 0) return part.toLowerCase();
        if (part.length === 2) return part.toUpperCase();
        if (part.length === 4) return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        return part;
    }).join("-");
}

// Languages you added become known to the rest of the app. A new language gets its own chip;
// one that shares a language with a built-in one (fr-CA next to fr-FR) joins that chip.
function registerCustomLanguages() {
    customLanguages.forEach(function(lang) {
        languageNames[lang.code] = lang.name;
        const prefix = languagePrefix(lang.code);
        if (!LANGUAGE_INFO[prefix]) LANGUAGE_INFO[prefix] = { name: lang.name, color: lang.color, soft: softOf(lang.color) };
    });
}

function loadGroupData() {
    const langs = readJsonList(CUSTOM_LANGUAGES_KEY);
    customLanguages = (Array.isArray(langs) ? langs : []).map(cleanCustomLanguage).filter(Boolean);
    const cats = readJsonList(CATEGORIES_KEY);
    categories = (Array.isArray(cats) ? cats : []).map(cleanCategory).filter(Boolean);
    const styles = readJsonList(GROUP_STYLES_KEY);
    groupStyles = (styles && typeof styles === "object" && !Array.isArray(styles)) ? styles : {};
    const order = readJsonList(GROUP_ORDER_KEY);
    groupOrder = (Array.isArray(order) ? order : []).filter(function(k) { return typeof k === "string"; });
    registerCustomLanguages();
}
loadGroupData();

// Which group a lesson belongs to on the home screen.
// Lessons saved before the types existed have no type, so they stay language lessons.
function lessonGroup(lesson) {
    if (lesson.type !== "other") return languagePrefix(lesson.l2Code);
    if (lesson.category && categories.some(function(c) { return c.id === lesson.category; })) return "cat:" + lesson.category;
    return "other";                       // no category (or its category was deleted)
}

function isCategoryGroup(key) {
    return key === "other" || key.indexOf("cat:") === 0;
}

// Name and colours of a group: a language prefix ("es"), "other" or "cat:<id>".
function languageInfo(key) {
    if (key.indexOf("cat:") === 0) {
        const category = categories.find(function(c) { return "cat:" + c.id === key; });
        if (!category) return LANGUAGE_INFO.other;
        return { name: category.name, color: category.color, soft: softOf(category.color) };
    }
    let info = LANGUAGE_INFO[key] ||
        { name: key.toUpperCase(), color: "#94a3b8", soft: "rgba(148, 163, 184, 0.16)" };
    const style = groupStyles[key];
    if (style && typeof style === "object") {
        const color = style.color ? cleanColour(style.color) : info.color;
        info = { name: (typeof style.name === "string" && style.name) ? style.name : info.name, color: color, soft: style.color ? softOf(color) : info.soft };
    }
    return info;
}

function applyGroupOrder(keys) {
    const rank = function(key) { const i = groupOrder.indexOf(key); return i === -1 ? 1e9 : i; };
    return keys.map(function(k, i) { return { k: k, i: i }; })
        .sort(function(a, b) { return (rank(a.k) - rank(b.k)) || (a.i - b.i); })
        .map(function(x) { return x.k; });
}

// The groups that get a chip, in bar order: languages (those with lessons), then categories
// (every category you made, even an empty one, plus "Other" if it has lessons).
function barGroups() {
    const used = new Set(library.map(lessonGroup));
    const languages = LANGUAGE_ORDER.filter(function(p) { return p !== "other" && used.has(p); })
        .concat([...used].filter(function(p) { return !isCategoryGroup(p) && !LANGUAGE_ORDER.includes(p); }).sort());
    const cats = categories.map(function(c) { return "cat:" + c.id; }).concat(used.has("other") ? ["other"] : []);
    return { languages: applyGroupOrder(languages), categories: applyGroupOrder(cats) };
}

// What the "Languages and categories" box lists: the bar, plus languages you added but have no lessons in yet.
function manageLists() {
    const bars = barGroups();
    const shown = new Set(bars.languages);
    const unused = [];
    customLanguages.forEach(function(l) {
        const p = languagePrefix(l.code);
        if (!BUILT_IN_LANGUAGE_PREFIXES.has(p) && !shown.has(p) && !unused.includes(p)) unused.push(p);
    });
    return { languages: applyGroupOrder(bars.languages.concat(unused)), categories: bars.categories };
}

function lessonCountFor(key) {
    return library.filter(function(l) { return lessonGroup(l) === key; }).length;
}

function nextFreeColour() {
    const used = new Set();
    Object.keys(LANGUAGE_INFO).forEach(function(k) { used.add(languageInfo(k).color); });
    categories.forEach(function(c) { used.add(c.color); });
    const free = COLOUR_CHOICES.find(function(c) { return !used.has(c); });
    return free || COLOUR_CHOICES[(categories.length + customLanguages.length) % COLOUR_CHOICES.length];
}

function newCategoryId() {
    return "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Returns the new category, or null if the phone's storage is full.
function addCategory(name, color, l2Code, l1Code) {
    const category = cleanCategory({ id: newCategoryId(), name: name, color: color, l2Code: l2Code, l1Code: l1Code });
    categories.push(category);
    if (!writeJson(CATEGORIES_KEY, categories)) {
        categories.pop();
        return null;
    }
    return category;
}

// Returns the language code (existing or new), or null if the phone's storage is full.
function addCustomLanguage(code, name) {
    code = normaliseLanguageCode(code);
    if (languageNames[code]) return code;                // already in the lists
    const prefix = languagePrefix(code);
    const color = LANGUAGE_INFO[prefix] ? LANGUAGE_INFO[prefix].color : nextFreeColour();
    customLanguages.push({ code: code, name: name, color: color });
    if (!writeJson(CUSTOM_LANGUAGES_KEY, customLanguages)) {
        customLanguages.pop();
        return null;
    }
    registerCustomLanguages();
    return code;
}

// Restore: bring back categories and languages that this phone does not have yet.
function restoreGroupData(data) {
    let changed = false;
    (Array.isArray(data.categories) ? data.categories : []).forEach(function(raw) {
        const clean = cleanCategory(raw);
        if (clean && !categories.some(function(c) { return c.id === clean.id; })) { categories.push(clean); changed = true; }
    });
    (Array.isArray(data.customLanguages) ? data.customLanguages : []).forEach(function(raw) {
        const clean = cleanCustomLanguage(raw);
        if (clean && !languageNames[clean.code]) { customLanguages.push(clean); changed = true; }
    });
    if (changed) {
        writeJson(CATEGORIES_KEY, categories);
        writeJson(CUSTOM_LANGUAGES_KEY, customLanguages);
        registerCustomLanguages();
        refreshLanguageSelects();
    }
}

// ── The language lists used when importing and when changing a lesson ──
const L2_CHOICES = [["es-ES", "Spanish"], ["en-GB", "English (UK)"], ["en-US", "English (US)"], ["it-IT", "Italian"],
    ["ru-RU", "Russian"], ["ja-JP", "Japanese"], ["fr-FR", "French"], ["pt-PT", "Portuguese (European)"], ["pt-BR", "Portuguese (Brazilian)"]];
const L1_CHOICES = [["en-GB", "English"], ["en-US", "English (US)"], ["es-ES", "Spanish"], ["it-IT", "Italian"],
    ["ru-RU", "Russian"], ["ja-JP", "Japanese"], ["fr-FR", "French"], ["pt-PT", "Portuguese (European)"], ["pt-BR", "Portuguese (Brazilian)"]];

// A common set of languages to choose from when adding one (the phone's own voices decide what can be spoken).
const WORLD_LANGUAGES = [
    ["af-ZA", "Afrikaans"], ["ar-SA", "Arabic"], ["bn-BD", "Bengali"], ["bg-BG", "Bulgarian"], ["ca-ES", "Catalan"],
    ["zh-CN", "Chinese (Mandarin, simplified)"], ["zh-TW", "Chinese (Mandarin, traditional)"], ["zh-HK", "Chinese (Cantonese)"],
    ["hr-HR", "Croatian"], ["cs-CZ", "Czech"], ["da-DK", "Danish"], ["nl-NL", "Dutch"], ["en-AU", "English (Australia)"],
    ["en-IE", "English (Ireland)"], ["en-IN", "English (India)"], ["et-EE", "Estonian"], ["fil-PH", "Filipino"], ["fi-FI", "Finnish"],
    ["fr-CA", "French (Canada)"], ["de-DE", "German"], ["el-GR", "Greek"], ["gu-IN", "Gujarati"], ["he-IL", "Hebrew"],
    ["hi-IN", "Hindi"], ["hu-HU", "Hungarian"], ["is-IS", "Icelandic"], ["id-ID", "Indonesian"], ["ga-IE", "Irish"],
    ["kn-IN", "Kannada"], ["ko-KR", "Korean"], ["lv-LV", "Latvian"], ["lt-LT", "Lithuanian"], ["ms-MY", "Malay"],
    ["ml-IN", "Malayalam"], ["mr-IN", "Marathi"], ["nb-NO", "Norwegian"], ["fa-IR", "Persian"], ["pl-PL", "Polish"],
    ["pa-IN", "Punjabi"], ["ro-RO", "Romanian"], ["sr-RS", "Serbian"], ["sk-SK", "Slovak"], ["sl-SI", "Slovenian"],
    ["es-MX", "Spanish (Mexico)"], ["es-US", "Spanish (US)"], ["sw-KE", "Swahili"], ["sv-SE", "Swedish"], ["ta-IN", "Tamil"],
    ["te-IN", "Telugu"], ["th-TH", "Thai"], ["tr-TR", "Turkish"], ["uk-UA", "Ukrainian"], ["ur-PK", "Urdu"],
    ["vi-VN", "Vietnamese"], ["cy-GB", "Welsh"]
];

const languagePickerPanel = document.getElementById("language-picker-panel");
const languagePickerList = document.getElementById("language-picker-list");
const languagePickerSearch = document.getElementById("language-picker-search");
const groupEditPanel = document.getElementById("group-edit-panel");
const lessonChangePanel = document.getElementById("lesson-change-panel");
const importCategorySetting = document.getElementById("import-category-setting");
const importCategorySelect = document.getElementById("import-category");

// (Re)fills a language list: the built-in choices, the languages you added, then "More languages...".
function fillLanguageSelect(select, choices, keep) {
    const wanted = (keep !== undefined && keep !== null) ? keep : select.value;
    select.innerHTML = "";
    const seen = new Set();
    choices.concat(customLanguages.map(function(l) { return [l.code, l.name]; })).forEach(function(choice) {
        if (seen.has(choice[0])) return;
        seen.add(choice[0]);
        const option = document.createElement("option");
        option.value = choice[0];
        option.textContent = choice[1];
        select.appendChild(option);
    });
    const more = document.createElement("option");
    more.value = MORE_LANGUAGES;
    more.textContent = "More languages\u2026";
    select.appendChild(more);
    setSelectValue(select, wanted);
    select.dataset.previous = select.value;
}

// Selects a value; if the list lacks it (a language from another phone), it is added so nothing silently changes.
function setSelectValue(select, value) {
    if (!value || value === MORE_LANGUAGES) return;
    if (![...select.options].some(function(o) { return o.value === value; })) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = languageNames[value] || value;
        select.insertBefore(option, select.options[select.options.length - 1]);
    }
    select.value = value;
}

function fillCategorySelect(select, selected) {
    select.innerHTML = "";
    categories.forEach(function(c) {
        const option = document.createElement("option");
        option.value = c.id;
        option.textContent = c.name;
        select.appendChild(option);
    });
    const other = document.createElement("option");
    other.value = "";
    other.textContent = languageInfo("other").name;
    select.appendChild(other);
    const add = document.createElement("option");
    add.value = NEW_CATEGORY;
    add.textContent = "New category\u2026";
    select.appendChild(add);
    select.value = categories.some(function(c) { return c.id === selected; }) ? selected : "";
    select.dataset.previous = select.value;
}

function refreshLanguageSelects() {
    fillLanguageSelect(l2LanguageSelect, L2_CHOICES);
    fillLanguageSelect(l1LanguageSelect, L1_CHOICES);
    fillLanguageSelect(document.getElementById("change-l2"), L2_CHOICES);
    fillLanguageSelect(document.getElementById("change-l1"), L1_CHOICES);
    fillLanguageSelect(document.getElementById("group-edit-l2"), L2_CHOICES);
    fillLanguageSelect(document.getElementById("group-edit-l1"), L1_CHOICES);
}
fillLanguageSelect(l2LanguageSelect, L2_CHOICES, "es-ES");
fillLanguageSelect(l1LanguageSelect, L1_CHOICES, "en-GB");
fillLanguageSelect(document.getElementById("change-l2"), L2_CHOICES, "es-ES");
fillLanguageSelect(document.getElementById("change-l1"), L1_CHOICES, "en-GB");
fillLanguageSelect(document.getElementById("group-edit-l2"), L2_CHOICES, "en-GB");
fillLanguageSelect(document.getElementById("group-edit-l1"), L1_CHOICES, "en-GB");

// Choosing "More languages..." opens the picker. Whatever is chosen is added and selected; closing it puts the old choice back.
[l2LanguageSelect, l1LanguageSelect, document.getElementById("change-l2"), document.getElementById("change-l1"),
 document.getElementById("group-edit-l2"), document.getElementById("group-edit-l1")].forEach(function(select) {
    select.addEventListener("change", function() {
        if (select.value !== MORE_LANGUAGES) { select.dataset.previous = select.value; return; }
        const previous = select.dataset.previous || select.options[0].value;
        openLanguagePicker(function(code) {
            refreshLanguageSelects();
            setSelectValue(select, code || previous);
            select.dataset.previous = select.value;
        });
    });
});

// Runs `callback` whenever a box closes, however it was closed (button, Back button, tap outside).
function onPanelClosed(panel, callback) {
    new MutationObserver(function() { if (panel.hidden) callback(); }).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
}

// ── Adding a language ──────────────────────────────────────────
let languagePickerCallback = null;

// true = the phone has a voice for it, false = it does not, null = the phone has not said (yet)
function voiceFoundFor(code) {
    let voices = [];
    try { voices = window.speechSynthesis.getVoices() || []; } catch (e) {}
    if (voices.length === 0) return null;
    const prefix = languagePrefix(code);
    return voices.some(function(v) { return String(v.lang || "").replace("_", "-").split("-")[0].toLowerCase() === prefix; });
}

function renderLanguagePicker() {
    const query = languagePickerSearch.value.trim().toLowerCase();
    languagePickerList.textContent = "";
    const rows = WORLD_LANGUAGES.filter(function(entry) {
        if (languageNames[entry[0]]) return false;                  // already in your lists
        return query === "" || entry[1].toLowerCase().indexOf(query) !== -1 || entry[0].toLowerCase().indexOf(query) !== -1;
    });
    if (rows.length === 0) {
        const none = document.createElement("p");
        none.className = "sheet-note";
        none.textContent = "No match. You can add it with its language code below.";
        languagePickerList.appendChild(none);
        return;
    }
    rows.forEach(function(entry) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "picker-row";
        button.dataset.code = entry[0];
        button.dataset.name = entry[1];
        const name = document.createElement("span");
        name.className = "picker-name";
        name.textContent = entry[1];
        const meta = document.createElement("span");
        meta.className = "picker-meta";
        const voice = voiceFoundFor(entry[0]);
        meta.textContent = entry[0] + (voice === true ? "  \u2713 voice" : voice === false ? "  no voice found" : "");
        button.appendChild(name);
        button.appendChild(meta);
        languagePickerList.appendChild(button);
    });
}

function openLanguagePicker(callback) {
    languagePickerCallback = callback;
    languagePickerSearch.value = "";
    document.getElementById("picker-custom-name").value = "";
    document.getElementById("picker-custom-code").value = "";
    renderLanguagePicker();
    languagePickerPanel.hidden = false;
}

function finishLanguagePicker(code) {
    const callback = languagePickerCallback;
    languagePickerCallback = null;
    languagePickerPanel.hidden = true;
    if (callback) callback(code);
}

onPanelClosed(languagePickerPanel, function() {
    if (languagePickerCallback) { const callback = languagePickerCallback; languagePickerCallback = null; callback(null); }
});
languagePickerSearch.addEventListener("input", renderLanguagePicker);
languagePickerList.addEventListener("click", function(event) {
    const row = event.target.closest("button[data-code]");
    if (!row) return;
    const code = addCustomLanguage(row.dataset.code, row.dataset.name);
    if (!code) { alert("This language could not be saved because the device storage is full."); return; }
    finishLanguagePicker(code);
});
document.getElementById("picker-custom-add").addEventListener("click", function() {
    const name = document.getElementById("picker-custom-name").value.replace(/\s+/g, " ").trim();
    const code = document.getElementById("picker-custom-code").value.trim();
    if (name === "") { alert("Please type a name for the language."); return; }
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(code)) {
        alert("That does not look like a language code. Codes look like \"la\", \"de\" or \"de-AT\".");
        return;
    }
    const added = addCustomLanguage(code, name);
    if (!added) { alert("This language could not be saved because the device storage is full."); return; }
    finishLanguagePicker(added);
});
document.getElementById("language-picker-close").addEventListener("click", function() { finishLanguagePicker(null); });
languagePickerPanel.addEventListener("click", function(event) {
    if (event.target === languagePickerPanel) finishLanguagePicker(null);
});

// ── Renaming, recolouring and deleting a group (and making a category) ──
let groupEdit = null;     // { key, colour, onDone, finished }

function openGroupEdit(options) {
    const key = options.key;                           // null = a new category
    const isCategory = key === null || key.indexOf("cat:") === 0;
    const info = key === null ? { name: "", color: nextFreeColour() } : languageInfo(key);
    groupEdit = { key: key, colour: info.color, onDone: options.onDone || null, finished: false };

    document.getElementById("group-edit-title").textContent = key === null ? "New category" : "Edit";
    const nameInput = document.getElementById("group-edit-name");
    nameInput.value = info.name;
    nameInput.placeholder = key === null ? "For example Geography" : "";
    document.getElementById("group-edit-category-only").hidden = !isCategory;
    if (isCategory) {
        const category = categories.find(function(c) { return "cat:" + c.id === key; });
        setSelectValue(document.getElementById("group-edit-l2"), category ? category.l2Code : "en-GB");
        setSelectValue(document.getElementById("group-edit-l1"), category ? category.l1Code : "en-GB");
        document.getElementById("group-edit-l2").dataset.previous = document.getElementById("group-edit-l2").value;
        document.getElementById("group-edit-l1").dataset.previous = document.getElementById("group-edit-l1").value;
    }

    const lessons = key === null ? 0 : lessonCountFor(key);
    const deleteButton = document.getElementById("group-edit-delete");
    const note = document.getElementById("group-edit-note");
    const isCustomLanguage = key !== null && !isCategoryGroup(key) && !BUILT_IN_LANGUAGE_PREFIXES.has(key);
    deleteButton.hidden = !(isCategory && key !== null) && !isCustomLanguage;
    note.textContent = "";
    if (isCategory && key !== null) {
        deleteButton.textContent = "Delete category";
        note.textContent = "Deleting a category never deletes lessons: they move to \u201cOther\u201d.";
    } else if (isCustomLanguage) {
        deleteButton.textContent = "Delete language";
        deleteButton.disabled = lessons > 0;
        note.textContent = lessons > 0 ? "This language is used by " + lessons + (lessons === 1 ? " lesson" : " lessons") + ", so it cannot be deleted." : "";
    } else if (key === "other") {
        note.textContent = "\u201cOther\u201d is where lessons go when they have no category, so it can be renamed and recoloured but not deleted.";
    } else if (key !== null) {
        note.textContent = "Clear the name to go back to the original one.";
    }
    if (!deleteButton.hidden && isCategory) deleteButton.disabled = false;

    renderColourChoices();
    groupEditPanel.hidden = false;
}

function renderColourChoices() {
    const box = document.getElementById("group-edit-colours");
    box.textContent = "";
    COLOUR_CHOICES.forEach(function(colour) {
        const swatch = document.createElement("button");
        swatch.type = "button";
        swatch.className = "swatch" + (colour === groupEdit.colour ? " on" : "");
        swatch.dataset.colour = colour;
        swatch.style.background = colour;
        swatch.setAttribute("aria-label", "Colour " + colour);
        swatch.setAttribute("aria-pressed", String(colour === groupEdit.colour));
        box.appendChild(swatch);
    });
}

document.getElementById("group-edit-colours").addEventListener("click", function(event) {
    const swatch = event.target.closest("button[data-colour]");
    if (!swatch || !groupEdit) return;
    groupEdit.colour = swatch.dataset.colour;
    renderColourChoices();
});

function finishGroupEdit(result) {
    if (!groupEdit) return;
    const callback = groupEdit.onDone;
    groupEdit.finished = true;
    groupEdit = null;
    groupEditPanel.hidden = true;
    renderLibrary();
    if (callback) callback(result);
}

onPanelClosed(groupEditPanel, function() {
    if (groupEdit && !groupEdit.finished) {
        const callback = groupEdit.onDone;
        groupEdit = null;
        if (callback) callback(null);
    }
});

document.getElementById("group-edit-save").addEventListener("click", function() {
    if (!groupEdit) return;
    const key = groupEdit.key;
    const name = document.getElementById("group-edit-name").value.replace(/\s+/g, " ").trim();
    const isCategory = key === null || key.indexOf("cat:") === 0;

    if (isCategory) {
        if (name === "") { alert("Please type a name for the category."); return; }
        const clash = categories.some(function(c) { return "cat:" + c.id !== key && c.name.toLowerCase() === name.toLowerCase(); });
        if (clash || name.toLowerCase() === languageInfo("other").name.toLowerCase()) { alert("There is already a category with that name."); return; }
        const l2 = document.getElementById("group-edit-l2").value;
        const l1 = document.getElementById("group-edit-l1").value;
        if (key === null) {
            const created = addCategory(name, groupEdit.colour, l2, l1);
            if (!created) { alert("This could not be saved because the device storage is full."); return; }
            finishGroupEdit(created);
        } else {
            const category = categories.find(function(c) { return "cat:" + c.id === key; });
            const before = JSON.parse(JSON.stringify(category));
            category.name = name.slice(0, 40);
            category.color = groupEdit.colour;
            category.l2Code = l2;
            category.l1Code = l1;
            if (!writeJson(CATEGORIES_KEY, categories)) {
                Object.assign(category, before);
                alert("This could not be saved because the device storage is full.");
                return;
            }
            finishGroupEdit(category);
        }
        return;
    }

    // A language, or "Other": only the name and colour can change, and only changes are kept.
    const base = key === "other" ? LANGUAGE_INFO.other : LANGUAGE_INFO[key];
    const style = {};
    if (name !== "" && name !== base.name) style.name = name.slice(0, 40);
    if (groupEdit.colour !== base.color) style.color = groupEdit.colour;
    const previous = groupStyles[key];
    if (Object.keys(style).length > 0) groupStyles[key] = style; else delete groupStyles[key];
    if (!writeJson(GROUP_STYLES_KEY, groupStyles)) {
        if (previous) groupStyles[key] = previous; else delete groupStyles[key];
        alert("This could not be saved because the device storage is full.");
        return;
    }
    finishGroupEdit(key);
});

document.getElementById("group-edit-delete").addEventListener("click", function() {
    if (!groupEdit || groupEdit.key === null) return;
    const key = groupEdit.key;
    if (key.indexOf("cat:") === 0) {
        const category = categories.find(function(c) { return "cat:" + c.id === key; });
        if (!category) return;
        const lessons = lessonCountFor(key);
        const question = lessons > 0
            ? 'Delete the category "' + category.name + '"? Its ' + lessons + (lessons === 1 ? " lesson is" : " lessons are") + ' kept and move to "' + languageInfo("other").name + '".'
            : 'Delete the category "' + category.name + '"?';
        if (!confirm(question)) return;
        const id = category.id;
        categories = categories.filter(function(c) { return c.id !== id; });
        writeJson(CATEGORIES_KEY, categories);
        let touched = false;
        library.forEach(function(l) { if (l.category === id) { delete l.category; touched = true; } });
        if (touched) saveLibrary();
        groupOrder = groupOrder.filter(function(k) { return k !== key; });
        writeJson(GROUP_ORDER_KEY, groupOrder);
        hiddenLanguages.delete(key);
        if (homeFilter === key) homeFilter = "all";
        saveHomeChoices();
        finishGroupEdit(null);
    } else {
        if (lessonCountFor(key) > 0) return;
        if (!confirm('Delete the language "' + languageInfo(key).name + '" from your lists?')) return;
        customLanguages.filter(function(l) { return languagePrefix(l.code) === key; }).forEach(function(l) { delete languageNames[l.code]; });
        customLanguages = customLanguages.filter(function(l) { return languagePrefix(l.code) !== key; });
        writeJson(CUSTOM_LANGUAGES_KEY, customLanguages);
        delete LANGUAGE_INFO[key];
        delete groupStyles[key];
        writeJson(GROUP_STYLES_KEY, groupStyles);
        groupOrder = groupOrder.filter(function(k) { return k !== key; });
        writeJson(GROUP_ORDER_KEY, groupOrder);
        refreshLanguageSelects();
        finishGroupEdit(null);
    }
});
document.getElementById("group-edit-close").addEventListener("click", function() { groupEditPanel.hidden = true; });
groupEditPanel.addEventListener("click", function(event) {
    if (event.target === groupEditPanel) groupEditPanel.hidden = true;
});

// Which language chip is selected, and which languages you have hidden.
let homeFilter = "all";
let hiddenLanguages = new Set();
try {
    homeFilter = localStorage.getItem("homeLanguageFilter") || "all";
    const savedHidden = JSON.parse(localStorage.getItem("hiddenLanguages") || "[]");
    if (Array.isArray(savedHidden)) hiddenLanguages = new Set(savedHidden);
} catch (e) {}

function saveHomeChoices() {
    try {
        localStorage.setItem("homeLanguageFilter", homeFilter);
        localStorage.setItem("hiddenLanguages", JSON.stringify([...hiddenLanguages]));
    } catch (e) {}
}

// ── Progress ──────────────────────────────────────────────────────
function totalSentences(lesson) {
    return (lesson.units || []).reduce(
        (sum, u) => sum + (Array.isArray(u.l2) ? u.l2.length : 1), 0);
}

function readLessonPosition(lessonId) {
    try {
        const raw = localStorage.getItem(positionKey(lessonId));
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

// { state: "new" | "reading" | "done", current, total, percent, at, finishedBefore }
// "done" means finished and still sitting at the end. A lesson finished earlier
// that you are now reading again is "reading", with finishedBefore = true.
function lessonStatus(lesson) {
    const total = Math.max(1, totalSentences(lesson));
    const position = readLessonPosition(lesson.id);
    if (!position || typeof position.sentence !== "number") {
        return { state: "new", current: 0, total: total, percent: 0, at: 0 };
    }
    const finishedBefore = position.finished === true;
    const done = finishedBefore && Math.floor(position.sentence) >= total - 1;
    const current = done ? total : Math.min(total, Math.floor(position.sentence) + 1);
    return {
        state: done ? "done" : "reading",
        current: current,
        total: total,
        percent: Math.round(current * 100 / total),
        at: position.at || 0,
        finishedBefore: finishedBefore
    };
}

// Languages that have at least one lesson, in a steady order.
function presentLanguages() {
    const bars = barGroups();
    return bars.languages.concat(bars.categories);
}

function lessonCardHtml(lesson, status, isNextUp) {
    const flag = FLAG_CLASS[lesson.l2Code] || "";
    const l2Name = languageNames[lesson.l2Code] || languagePrefix(lesson.l2Code).toUpperCase();
    const l1Name = languageNames[lesson.l1Code] || languagePrefix(lesson.l1Code).toUpperCase();

    let progress;
    if (status.state === "done") {
        progress = '<span class="progress-track"><span class="progress-fill" style="width:100%"></span></span>' +
            '<span class="progress-text"><span class="done-tag"><svg width="14" height="14"><use href="#i-check"/></svg>Done</span>' +
            '<span>· ' + status.total + ' / ' + status.total + '</span></span>';
    } else if (status.state === "reading") {
        const finishedMark = status.finishedBefore
            ? '<span class="done-tag" title="Finished before" aria-label="Finished before"><svg width="14" height="14"><use href="#i-check"/></svg></span>'
            : '';
        progress = '<span class="progress-track"><span class="progress-fill" style="width:' + status.percent + '%"></span></span>' +
            '<span class="progress-text">' + finishedMark + '<span><b>' + status.current + '</b> / ' + status.total +
            ' · ' + status.percent + '%</span></span>';
    } else {
        progress = '<span class="progress-text"><span>Not started</span></span>';
    }

    return '<div class="lesson-card">' +
        '<button type="button" class="lesson-open" data-open="' + escapeHtml(lesson.id) + '">' +
            '<span class="lesson-head">' +
                '<span class="flag ' + flag + '" aria-hidden="true"></span>' +
                '<span class="lesson-text">' +
                    '<span class="lesson-title" style="display:block">' + escapeHtml(lesson.title) + '</span>' +
                    '<span class="lesson-meta" style="display:block">' + escapeHtml(l2Name) + ' → ' + escapeHtml(l1Name) +
                        (isNextUp ? ' · <span class="next-up">Next up</span>' : '') + '</span>' +
                '</span>' +
                '<span class="lang-badge">' + escapeHtml(languagePrefix(lesson.l2Code).toUpperCase()) + '</span>' +
            '</span>' +
            progress +
        '</button>' +
        '<button type="button" class="lesson-menu" data-menu="' + escapeHtml(lesson.id) + '" ' +
            'title="Rename or delete" aria-label="Lesson options: ' + escapeHtml(lesson.title) + '">' +
            '<svg width="18" height="18"><use href="#i-more"/></svg></button>' +
        '</div>';
}

function renderLibrary() {
    const scrollTop = libraryList.scrollTop;
    const oldChips = libraryList.querySelector(".chips");
    const chipScroll = oldChips ? oldChips.scrollLeft : 0;       // keep the bar where you had slid it

    if (library.length === 0 && categories.length === 0) {
        addLessonLabel.textContent = "Add lesson";
        libraryList.innerHTML =
            '<p class="empty-state">No lessons yet.<br>Tap "Add lesson" to import one.</p>';
        return;
    }

    const bars = barGroups();
    const present = bars.languages.concat(bars.categories);
    const visible = present.filter(p => !hiddenLanguages.has(p));
    if (homeFilter !== "all" && !visible.includes(homeFilter)) homeFilter = "all";

    // Lessons in each visible language, in the order they were imported
    // (so chapters read in sequence), with their progress.
    const byLanguage = {};
    visible.forEach(prefix => {
        byLanguage[prefix] = library
            .map((lesson, index) => ({ lesson: lesson, index: index }))
            .filter(entry => lessonGroup(entry.lesson) === prefix)
            .sort((a, b) => ((a.lesson.pile ? 1 : 0) - (b.lesson.pile ? 1 : 0)) ||        // review piles stay at the bottom
                            ((a.lesson.createdAt || 0) - (b.lesson.createdAt || 0)) || (a.index - b.index))
            .map(entry => ({ lesson: entry.lesson, status: lessonStatus(entry.lesson) }));
    });

    // "Next up": the first lesson not yet started, once you have started or finished another in that language
    const nextUpId = {};
    visible.forEach(prefix => {
        const entries = byLanguage[prefix];
        if (entries.some(e => e.status.state !== "new")) {
            const firstNew = entries.find(e => e.status.state === "new" && !e.lesson.pile);
            if (firstNew) nextUpId[prefix] = firstNew.lesson.id;
        }
    });

    // Continue card: the unfinished lesson you read most recently
    let latest = null;
    visible.forEach(prefix => byLanguage[prefix].forEach(entry => {
        if (entry.status.state === "reading" && entry.status.at > 0 &&
            (!latest || entry.status.at > latest.status.at)) latest = entry;
    }));

    let html = "";
    if (latest) {
        const info = languageInfo(lessonGroup(latest.lesson));
        html += '<button type="button" class="continue-card" data-open="' + escapeHtml(latest.lesson.id) +
            '" style="--c:' + info.color + '">' +
            '<span class="continue-text"><span class="continue-label">Continue reading</span>' +
            '<span class="continue-title">' + escapeHtml(latest.lesson.title) + '</span></span>' +
            '<span class="continue-go">' + latest.status.current + ' / ' + latest.status.total + ' →</span></button>';
    }

    // The bar: All, the languages, a thin divider, then the categories. The button that opens
    // "Languages and categories" is pinned at the right end, outside the part that slides.
    const chipHtml = function(prefix) {
        const info = languageInfo(prefix);
        const on = homeFilter === prefix;
        return '<button type="button" class="chip lang' + (isCategoryGroup(prefix) ? ' cat' : '') + (on ? ' on' : '') +
            '" data-filter="' + escapeHtml(prefix) + '" aria-pressed="' + on + '" style="--c:' + info.color + ';--soft:' + info.soft + '">' +
            escapeHtml(info.name) + '</button>';
    };
    const languageChips = bars.languages.filter(p => !hiddenLanguages.has(p));
    const categoryChips = bars.categories.filter(p => !hiddenLanguages.has(p));
    html += '<div class="chip-bar"><div class="chips" role="group" aria-label="Filter by language or category">' +
        '<button type="button" class="chip' + (homeFilter === "all" ? ' on' : '') + '" data-filter="all" ' +
        'aria-pressed="' + (homeFilter === "all") + '">All</button>' +
        languageChips.map(chipHtml).join("") +
        ((languageChips.length > 0 && categoryChips.length > 0) ? '<span class="chip-divider" aria-hidden="true"></span>' : '') +
        categoryChips.map(chipHtml).join("") +
        '</div>' +
        '<button type="button" class="chip manage" data-action="languages" ' +
        'aria-label="Languages and categories" title="Languages and categories">' +
        '<svg width="18" height="18"><use href="#i-sliders"/></svg></button></div>';

    // Sections: the language you read most recently comes first
    const shown = (homeFilter === "all" ? visible.filter(p => byLanguage[p].length > 0) : [homeFilter]).slice();
    const newest = prefix => Math.max(0, ...byLanguage[prefix].map(e => e.status.at));
    shown.sort((a, b) => (newest(b) - newest(a)) || (visible.indexOf(a) - visible.indexOf(b)));

    if (shown.length === 0) {
        html += (present.length > 0 && visible.length === 0)
            ? '<p class="empty-state">Everything is hidden.<br>Use the button above to show it.</p>'
            : '<p class="empty-state">No lessons yet.<br>Tap "Add lesson" to import one.</p>';
    }
    shown.forEach(prefix => {
        const info = languageInfo(prefix);
        const entries = byLanguage[prefix];
        html += '<section class="lang-section" style="--c:' + info.color + '"><h2>' +
            escapeHtml(info.name) + '</h2>' +
            (entries.length === 0
                ? '<p class="empty-state">No lessons in ' + escapeHtml(info.name) + ' yet.<br>Tap "Add ' + escapeHtml(info.name) + ' lesson" to import one.</p>'
                : entries.map(e => lessonCardHtml(e.lesson, e.status, nextUpId[prefix] === e.lesson.id)).join("")) +
            '</section>';
    });

    libraryList.innerHTML = html;
    libraryList.scrollTop = scrollTop;
    const newChips = libraryList.querySelector(".chips");
    if (newChips) newChips.scrollLeft = chipScroll;
    addLessonLabel.textContent = (homeFilter === "all" || homeFilter === "other")
        ? "Add lesson" : "Add " + languageInfo(homeFilter).name + " lesson";
}

// One listener for everything on the home list (cards, chips, delete buttons)
libraryList.addEventListener("click", function(event) {
    const target = event.target.closest("[data-open], [data-menu], [data-filter], [data-action]");
    if (!target) return;
    if (target.dataset.open) {
        openLesson(target.dataset.open);
    } else if (target.dataset.menu) {
        openLessonMenu(target.dataset.menu);
    } else if (target.dataset.filter) {
        homeFilter = target.dataset.filter;
        saveHomeChoices();
        renderLibrary();
    } else if (target.dataset.action === "languages") {
        openLanguagesPanel();
    }
});

// ── Languages and categories: show or hide, reorder, rename, recolour, add ──────────
function manageRowFor(key, position, segmentLength) {
    const info = languageInfo(key);
    const count = lessonCountFor(key);
    const onBar = barGroups().languages.concat(barGroups().categories).includes(key);

    const row = document.createElement("div");
    row.className = "language-row";
    row.style.setProperty("--c", info.color);

    const dot = document.createElement("span");
    dot.className = "language-dot";
    const text = document.createElement("span");
    text.className = "language-text";
    const name = document.createElement("span");
    name.className = "language-name";
    name.textContent = info.name;
    const small = document.createElement("span");
    small.className = "language-count";
    small.textContent = count + " lesson" + (count === 1 ? "" : "s");
    text.appendChild(name);
    text.appendChild(small);

    const mk = function(label, aria, attrs, disabled) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "row-btn";
        b.textContent = label;
        b.setAttribute("aria-label", aria);
        Object.keys(attrs).forEach(function(k) { b.dataset[k] = attrs[k]; });
        b.disabled = !!disabled;
        return b;
    };
    const up = mk("\u25B2", "Move " + info.name + " earlier", { move: "up", key: key }, position === 0);
    const down = mk("\u25BC", "Move " + info.name + " later", { move: "down", key: key }, position === segmentLength - 1);
    const edit = mk("Edit", "Edit " + info.name, { edit: "1", key: key }, false);
    edit.classList.add("row-edit");

    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "switch" + (onBar ? "" : " invisible");
    box.dataset.lang = key;
    box.checked = !hiddenLanguages.has(key);
    box.setAttribute("aria-label", "Show " + info.name);

    [dot, text, up, down, edit, box].forEach(function(el) { row.appendChild(el); });
    return row;
}

function renderManageList() {
    const lists = manageLists();
    languagesList.textContent = "";
    const heading = function(label) {
        const h = document.createElement("div");
        h.className = "group-heading";
        h.textContent = label;
        languagesList.appendChild(h);
    };
    if (lists.languages.length > 0) {
        heading("Languages");
        lists.languages.forEach(function(key, i) { languagesList.appendChild(manageRowFor(key, i, lists.languages.length)); });
    }
    heading("Categories");
    if (lists.categories.length === 0) {
        const none = document.createElement("p");
        none.className = "sheet-note";
        none.textContent = "No categories yet. A category holds quizzes, revision and anything else that is not a language lesson.";
        languagesList.appendChild(none);
    }
    lists.categories.forEach(function(key, i) { languagesList.appendChild(manageRowFor(key, i, lists.categories.length)); });
}

function openLanguagesPanel() {
    renderManageList();
    languagesPanel.hidden = false;
}

function moveGroup(key, delta) {
    const lists = manageLists();
    const segment = lists.languages.includes(key) ? lists.languages : lists.categories;
    const i = segment.indexOf(key);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= segment.length) return;
    const swap = segment[i]; segment[i] = segment[j]; segment[j] = swap;
    groupOrder = lists.languages.concat(lists.categories);
    writeJson(GROUP_ORDER_KEY, groupOrder);
    renderManageList();
    renderLibrary();
}

languagesList.addEventListener("change", function(event) {
    const box = event.target.closest("input[data-lang]");
    if (!box) return;
    if (box.checked) hiddenLanguages.delete(box.dataset.lang);
    else hiddenLanguages.add(box.dataset.lang);
    saveHomeChoices();
    renderLibrary();
});

languagesList.addEventListener("click", function(event) {
    const button = event.target.closest("button[data-key]");
    if (!button) return;
    if (button.dataset.move) {
        moveGroup(button.dataset.key, button.dataset.move === "up" ? -1 : 1);
    } else if (button.dataset.edit) {
        openGroupEdit({ key: button.dataset.key, onDone: renderManageList });
    }
});

document.getElementById("languages-add-category").addEventListener("click", function() {
    openGroupEdit({ key: null, onDone: renderManageList });
});
document.getElementById("languages-add-language").addEventListener("click", function() {
    openLanguagePicker(function(code) { if (code) renderManageList(); });
});

function closeLanguagesPanel() {
    languagesPanel.hidden = true;
}
document.getElementById("languages-close").addEventListener("click", closeLanguagesPanel);
document.getElementById("languages-done").addEventListener("click", closeLanguagesPanel);
languagesPanel.addEventListener("click", function(event) {
    if (event.target === languagesPanel) closeLanguagesPanel();
});

// ── Rename or delete a lesson ─────────────────────────────────────
let menuLessonId = null;

function openLessonMenu(lessonId) {
    const lesson = library.find(l => l.id === lessonId);
    if (!lesson) return;
    menuLessonId = lessonId;
    lessonNameInput.value = lesson.title;
    lessonExportStatus.textContent = "";
    document.getElementById("lesson-clear-marks").hidden = (loadPassed(lessonId).size === 0);
    document.getElementById("lesson-change-button").hidden = !!lesson.pile;      // review piles keep their languages
    lessonMenuPanel.hidden = false;
}

function closeLessonMenu() {
    lessonMenuPanel.hidden = true;
    menuLessonId = null;
}

function saveLessonName() {
    const lesson = library.find(l => l.id === menuLessonId);
    const name = lessonNameInput.value.trim();
    if (!lesson) { closeLessonMenu(); return; }
    if (name === "") { lessonNameInput.focus(); return; }      // a lesson needs a name

    const oldName = lesson.title;
    lesson.title = name;
    if (!saveLibrary()) {
        lesson.title = oldName;
        alert("The new name could not be saved because the device storage is full.");
        return;
    }
    closeLessonMenu();
    renderLibrary();
}

// ── Change category / languages ──────────────────────────────────
const changeTypeSelect = document.getElementById("change-type");
const changeCategorySetting = document.getElementById("change-category-setting");
const changeCategorySelect = document.getElementById("change-category");
const changeL2Select = document.getElementById("change-l2");
const changeL1Select = document.getElementById("change-l1");
let changeLessonId = null;

function openLessonChange(lessonId) {
    const lesson = library.find(l => l.id === lessonId);
    if (!lesson || lesson.pile) return;
    changeLessonId = lessonId;
    refreshLanguageSelects();
    changeTypeSelect.value = lesson.type === "other" ? "other" : "language";
    fillCategorySelect(changeCategorySelect, lesson.category || "");
    changeCategorySetting.hidden = changeTypeSelect.value !== "other";
    setSelectValue(changeL2Select, lesson.l2Code);
    setSelectValue(changeL1Select, lesson.l1Code);
    changeL2Select.dataset.previous = changeL2Select.value;
    changeL1Select.dataset.previous = changeL1Select.value;
    lessonChangePanel.hidden = false;
}

changeTypeSelect.addEventListener("change", function() {
    changeCategorySetting.hidden = changeTypeSelect.value !== "other";
});
changeCategorySelect.addEventListener("change", function() {
    if (changeCategorySelect.value !== NEW_CATEGORY) {
        changeCategorySelect.dataset.previous = changeCategorySelect.value;
        return;
    }
    const previous = changeCategorySelect.dataset.previous || "";
    openGroupEdit({ key: null, onDone: function(created) {
        fillCategorySelect(changeCategorySelect, created ? created.id : previous);
    } });
});

document.getElementById("lesson-change-save").addEventListener("click", function() {
    const lesson = library.find(l => l.id === changeLessonId);
    if (!lesson) { lessonChangePanel.hidden = true; return; }
    const l2 = changeL2Select.value;
    const l1 = changeL1Select.value;
    if (l2 === MORE_LANGUAGES || l1 === MORE_LANGUAGES) return;

    const before = { type: lesson.type, category: lesson.category, l2Code: lesson.l2Code, l2Name: lesson.l2Name, l1Code: lesson.l1Code, l1Name: lesson.l1Name };
    if (changeTypeSelect.value === "other") {
        lesson.type = "other";
        const chosen = changeCategorySelect.value;
        if (chosen && chosen !== NEW_CATEGORY && categories.some(c => c.id === chosen)) lesson.category = chosen;
        else delete lesson.category;
    } else {
        delete lesson.type;
        delete lesson.category;
    }
    lesson.l2Code = l2;
    lesson.l2Name = languageNames[l2] || languagePrefix(l2).toUpperCase();
    lesson.l1Code = l1;
    lesson.l1Name = languageNames[l1] || languagePrefix(l1).toUpperCase();

    if (!saveLibrary()) {
        Object.keys(before).forEach(function(k) { if (before[k] === undefined) delete lesson[k]; else lesson[k] = before[k]; });
        alert("The change could not be saved because the device storage is full.");
        return;
    }
    const group = lessonGroup(lesson);
    hiddenLanguages.delete(group);                       // make sure it shows on the home screen
    if (homeFilter !== "all") homeFilter = group;
    saveHomeChoices();
    lessonChangePanel.hidden = true;
    renderLibrary();
});
document.getElementById("lesson-change-close").addEventListener("click", function() { lessonChangePanel.hidden = true; });
lessonChangePanel.addEventListener("click", function(event) {
    if (event.target === lessonChangePanel) lessonChangePanel.hidden = true;
});
document.getElementById("lesson-change-button").addEventListener("click", function() {
    const lessonId = menuLessonId;
    closeLessonMenu();
    if (lessonId) openLessonChange(lessonId);
});

document.getElementById("lesson-menu-close").addEventListener("click", closeLessonMenu);
document.getElementById("lesson-name-save").addEventListener("click", saveLessonName);
document.getElementById("lesson-delete-button").addEventListener("click", function() {
    const lessonId = menuLessonId;
    closeLessonMenu();
    if (lessonId) deleteLesson(lessonId);                       // asks "Delete ...?" first
});
lessonNameInput.addEventListener("keydown", function(event) {
    if (event.key === "Enter") { event.preventDefault(); saveLessonName(); }
});
lessonMenuPanel.addEventListener("click", function(event) {
    if (event.target === lessonMenuPanel) closeLessonMenu();     // tap outside the card
});

// ═══════════════════════════════════════════════════════════════
//  EXPORT AND BACKUP
// ═══════════════════════════════════════════════════════════════
// Export lesson: one lesson as a spreadsheet (a header row, then columns A, B, C),
// which can be edited and imported again. Back up all lessons: one file with
// every lesson and your place in each. Restore only ever adds lessons.

const lessonExportStatus = document.getElementById("lesson-export-status");
const backupStatus = document.getElementById("backup-status");
const restoreInput = document.getElementById("restore-input");

// Hands a file to the phone: the Share menu if it allows it (Drive, email, Files...),
// otherwise an ordinary download.
async function deliverFile(filename, mime, parts) {
    const file = new File(parts, filename, { type: mime });
    if (navigator.canShare && navigator.share) {
        let canShareFile = false;
        try { canShareFile = navigator.canShare({ files: [file] }); } catch (e) {}
        if (canShareFile) {
            try {
                await navigator.share({ files: [file], title: filename });
                return "shared";
            } catch (e) {
                if (e && e.name === "AbortError") return "cancelled";   // closed the Share menu
                // anything else: fall through to a download
            }
        }
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function() { URL.revokeObjectURL(url); }, 15000);
    return "downloaded";
}

function safeFileName(title) {
    const cleaned = String(title || "").replace(/[\\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim();
    return (cleaned || "lesson").slice(0, 80);
}

// A lesson as rows of text: a header, then A (L1), B (L2) and, if any row has one, C.
function lessonToRows(lesson) {
    const cell = v => Array.isArray(v)
        ? v.map(s => String(s == null ? "" : s).trim()).filter(Boolean).join(" ")
        : String(v == null ? "" : v).trim();
    const rows = (lesson.units || []).map(u => [cell(u.l1), cell(u.l2), cell(u.l3)]);
    const hasThird = rows.some(r => r[2] !== "");
    const header = [lesson.l1Name || "L1", lesson.l2Name || "L2"];
    if (hasThird) header.push("Third view");
    const body = rows.map(r => hasThird ? r : r.slice(0, 2));

    // Bookmarks go back in as "*BM* label" rows, just above the row they point at,
    // so the lesson can be imported again with its bookmarks intact.
    const marks = lesson.pile ? [] : loadBookmarks(lesson.id).sort((a, b) => a.row - b.row);
    if (marks.length === 0) return [header].concat(body);
    const headingRow = function(mark) {
        const row = ["*BM* " + mark.label.replace(/\s+/g, " ").trim(), "", ""];
        return hasThird ? row : row.slice(0, 2);
    };
    const out = [];
    let next = 0;
    body.forEach(function(row, index) {
        while (next < marks.length && marks[next].row <= index) out.push(headingRow(marks[next++]));
        out.push(row);
    });
    while (next < marks.length) out.push(headingRow(marks[next++]));
    return [header].concat(out);
}

async function exportLessonSpreadsheet() {
    const lesson = library.find(l => l.id === menuLessonId);
    if (!lesson) return;
    if (typeof XLSX === "undefined") {
        alert("The spreadsheet reader could not be loaded. Connect to the internet and reload the app, then try again.");
        return;
    }
    let bytes;
    try {
        const sheet = XLSX.utils.aoa_to_sheet(lessonToRows(lesson));
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, sheet, "Lesson");
        bytes = XLSX.write(book, { bookType: "xlsx", type: "array" });
    } catch (e) {
        console.error("Export failed:", e);
        lessonExportStatus.textContent = "The spreadsheet could not be made.";
        return;
    }
    lessonExportStatus.textContent = "";
    const result = await deliverFile(
        safeFileName(lesson.title) + ".xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        [bytes]);
    lessonExportStatus.textContent =
        result === "shared" ? "Exported."
        : result === "downloaded" ? "Saved to your Downloads folder."
        : "";
}

async function backUpAllLessons() {
    if (library.length === 0) {
        backupStatus.textContent = "There are no lessons to back up yet.";
        return;
    }
    const positions = {};
    library.forEach(function(lesson) {
        try {
            const raw = localStorage.getItem(positionKey(lesson.id));
            if (raw) positions[lesson.id] = JSON.parse(raw);
        } catch (e) {}
    });
    const marks = {};
    library.forEach(function(lesson) {
        const passed = loadPassed(lesson.id);
        if (passed.size > 0) marks[lesson.id] = Array.from(passed);
    });
    const bookmarks = {};
    library.forEach(function(lesson) {
        const items = loadBookmarks(lesson.id);
        if (items.length > 0) bookmarks[lesson.id] = items;
    });
    const patterns = {};
    library.forEach(function(lesson) {
        const own = loadLessonPattern(lesson.id);
        if (own) patterns[lesson.id] = own;
    });
    const data = {
        app: "SwitchReader",
        kind: "backup",
        version: 1,
        build: APP_BUILD,
        exportedAt: new Date().toISOString(),
        lessons: library,
        positions: positions,
        marks: marks,
        bookmarks: bookmarks,
        patterns: patterns,
        categories: categories,
        customLanguages: customLanguages
    };
    backupStatus.textContent = "";
    const count = library.length;
    const noun = count === 1 ? "1 lesson" : count + " lessons";
    const result = await deliverFile(
        "switchreader-backup-" + new Date().toISOString().slice(0, 10) + ".json",
        "application/json",
        [JSON.stringify(data)]);
    backupStatus.textContent =
        result === "shared" ? "Backup sent (" + noun + ")."
        : result === "downloaded" ? "Backup saved to your Downloads folder (" + noun + ")."
        : "";
}

function rowKey(unit) {
    return (unit.l1 || []).join("\u0001") + "\u0002" + (unit.l2 || []).join("\u0001");
}

async function restoreFromBackup(file) {
    backupStatus.textContent = "";
    let data;
    try {
        data = JSON.parse(await file.text());
    } catch (e) {
        showMessage("Could not restore", "That file could not be read as a SwitchReader backup.");
        return;
    }
    if (!data || data.app !== "SwitchReader" || data.kind !== "backup" || !Array.isArray(data.lessons)) {
        showMessage("Could not restore", "That file is not a SwitchReader backup. Backups are made with \u201cBack up all lessons\u201d in Settings.");
        return;
    }

    const usable = data.lessons.filter(l =>
        l && typeof l.id === "string" && typeof l.title === "string" &&
        typeof l.l2Code === "string" && typeof l.l1Code === "string" &&
        Array.isArray(l.units) && l.units.every(u => u && typeof u === "object"));
    const skipped = data.lessons.length - usable.length;

    const snapshot = JSON.parse(JSON.stringify(library));     // so a failed save can be undone
    const addedLessons = [];
    let alreadyHere = 0;
    let rowsAdded = 0;

    usable.forEach(function(lesson) {
        const existing = library.find(l => l.id === lesson.id);
        if (!existing) {
            library.push(JSON.parse(JSON.stringify(lesson)));
            addedLessons.push(lesson);
        } else if (existing.pile && lesson.pile) {              // review piles: add the missing rows
            const have = new Set(existing.units.map(rowKey));
            lesson.units.forEach(function(unit) {
                if (!have.has(rowKey(unit))) {
                    existing.units.push(JSON.parse(JSON.stringify(unit)));
                    have.add(rowKey(unit));
                    rowsAdded++;
                }
            });
        } else {
            alreadyHere++;                                      // left exactly as it is
        }
    });

    if (addedLessons.length === 0 && rowsAdded === 0) {
        showMessage("No changes made", skipped > 0
            ? "Nothing could be restored: " + skipped + (skipped === 1 ? " lesson" : " lessons") + " in the file could not be used."
            : "Every lesson in the backup is already here, so nothing was changed.");
        return;
    }

    if (!saveLibrary()) {
        library = snapshot;
        showMessage("Could not restore", "The device storage is full, so nothing was changed. Delete a lesson you no longer need, then try again.");
        return;
    }

    // Categories and languages you had added come back too (only the missing ones),
    // so the restored lessons land in the right place on the home screen.
    restoreGroupData(data);

    // Put back your place in the lessons that were added
    const positions = (data.positions && typeof data.positions === "object") ? data.positions : {};
    const marksData = (data.marks && typeof data.marks === "object") ? data.marks : {};
    const bookmarksData = (data.bookmarks && typeof data.bookmarks === "object") ? data.bookmarks : {};
    const patternsData = (data.patterns && typeof data.patterns === "object") ? data.patterns : {};
    addedLessons.forEach(function(lesson) {
        if (patternsData[lesson.id] && typeof patternsData[lesson.id] === "object") {
            saveLessonPattern(lesson.id, patternsData[lesson.id]);
        }
        if (Array.isArray(bookmarksData[lesson.id]) && !lesson.pile) {
            const wanted = bookmarksData[lesson.id]
                .filter(function(b) { return b && typeof b.row === "number" && typeof b.label === "string"; })
                .map(function(b) { return { row: Math.floor(b.row), label: b.label }; })
                .filter(function(b) { return b.row >= 0 && b.row < lesson.units.length; });
            saveBookmarks(lesson.id, wanted);
        }
        if (Array.isArray(marksData[lesson.id])) {
            savePassed(lesson.id, new Set(marksData[lesson.id].filter(function(h) { return typeof h === "string"; })));
        }
        const place = positions[lesson.id];
        if (place && typeof place === "object") {
            try { localStorage.setItem(positionKey(lesson.id), JSON.stringify(place)); } catch (e) {}
        }
        hiddenLanguages.delete(lessonGroup(lesson));            // make sure it shows on the home screen
    });
    saveHomeChoices();
    renderLibrary();

    const parts = [];
    if (addedLessons.length > 0) parts.push(addedLessons.length + (addedLessons.length === 1 ? " lesson" : " lessons") + " added");
    if (rowsAdded > 0) parts.push(rowsAdded + (rowsAdded === 1 ? " row" : " rows") + " added to review piles");
    if (alreadyHere > 0) parts.push(alreadyHere + " already here (left as they are)");
    if (skipped > 0) parts.push(skipped + " could not be used");
    showMessage("Restored!", parts.join("\n"));
}

document.getElementById("lesson-export-button").addEventListener("click", exportLessonSpreadsheet);
document.getElementById("backup-button").addEventListener("click", backUpAllLessons);
document.getElementById("restore-button").addEventListener("click", function() { restoreInput.click(); });
restoreInput.addEventListener("change", async function() {
    const file = restoreInput.files && restoreInput.files[0];
    restoreInput.value = "";                                    // so the same file can be chosen again
    if (file) await restoreFromBackup(file);
});

// ═══════════════════════════════════════════════════════════════
//  REVIEW
// ═══════════════════════════════════════════════════════════════
// Test yourself on the rows of a lesson, one card at a time:
//   Produce = see L1, say the L2    Read = see L2, grasp the L1
//   Listen  = hear the L2 (text hidden), grasp the L1
// A card goes question -> answer -> Pass or Fail. Passed rows are remembered
// per lesson so that "Not yet passed" can pick up where you left off.

const REVIEW_STYLES = {
    produce: { q: "l1", a: "l2", hidden: false },
    read:    { q: "l2", a: "l1", hidden: false },
    listen:  { q: "l2", a: "l1", hidden: true }
};

// How a style asks its questions. In a language lesson, Produce asks the L1 and wants the L2, while
// Read and Listen ask the L2. In a quiz (an Other lesson) the question is always column A (L1) and
// the answer column B, whatever the style, so that no style gives the answer away.
function reviewStyleInfo(style, lesson) {
    const info = REVIEW_STYLES[style];
    if (lesson && lesson.type === "other") return { q: "l1", a: "l2", hidden: info.hidden };
    return info;
}

const reviewBody = document.getElementById("review-body");
const reviewActions = document.getElementById("review-actions");
const reviewProgress = document.getElementById("review-progress");
const reviewFromInput = document.getElementById("review-from");
const reviewToInput = document.getElementById("review-to");
const reviewStartHere = document.getElementById("review-start-here");
const reviewEndHere = document.getElementById("review-end-here");

// ── Message box (used for clear results) ───────────────────────
function showToast(text, kind) {
    const toast = document.getElementById("toast");
    toast.textContent = text;
    toast.className = "review-splash " + kind;
    void toast.offsetWidth;                 // lets the animation start again
    toast.classList.add("show");
}

function showMessage(title, text) {
    document.getElementById("message-title").textContent = title;
    document.getElementById("message-text").textContent = text || "";
    messagePanel.hidden = false;
}
document.getElementById("message-ok").addEventListener("click", function() { messagePanel.hidden = true; });
messagePanel.addEventListener("click", function(event) {
    if (event.target === messagePanel) messagePanel.hidden = true;
});

// ── Review settings (Settings > Review) ────────────────────────
const REVIEW_SETTING_BOXES = {
    swipe: "rv-swipe",
    produceAnswer: "rv-produce-answer",
    produceQuestion: "rv-produce-question",
    readQuestion: "rv-read-question",
    readAnswer: "rv-read-answer",
    listenAnswer: "rv-listen-answer",
    autoPile: "rv-auto-pile",
    tones: "rv-tones",
    keepAwake: "rv-keep-awake"
};
const REVIEW_SETTING_DEFAULTS = {
    swipe: true,
    produceAnswer: true, produceQuestion: false,
    readQuestion: false, readAnswer: false,
    listenAnswer: false, autoPile: false,
    tones: true, keepAwake: true,
    autoReveal: 0                     // seconds until the answer shows by itself (0 = off)
};
let reviewSettings = Object.assign({}, REVIEW_SETTING_DEFAULTS);
try {
    const stored = JSON.parse(localStorage.getItem("switchreader-review-settings") || "{}");
    Object.keys(REVIEW_SETTING_DEFAULTS).forEach(function(key) {
        if (typeof REVIEW_SETTING_DEFAULTS[key] === "boolean") {
            if (typeof stored[key] === "boolean") reviewSettings[key] = stored[key];
        } else if (typeof stored[key] === "number") {
            reviewSettings[key] = Math.max(0, Math.min(20, Math.round(stored[key])));
        }
    });
} catch (e) {}

function saveReviewSettings() {
    try { localStorage.setItem("switchreader-review-settings", JSON.stringify(reviewSettings)); } catch (e) {}
}

Object.keys(REVIEW_SETTING_BOXES).forEach(function(key) {
    const box = document.getElementById(REVIEW_SETTING_BOXES[key]);
    box.checked = reviewSettings[key];
    box.addEventListener("change", function() {
        reviewSettings[key] = box.checked;
        saveReviewSettings();
    });
});

// The "show the answer automatically" slider
const autoRevealSlider = document.getElementById("rv-auto-reveal");
const autoRevealValue = document.getElementById("rv-auto-reveal-value");
function showAutoRevealValue() {
    autoRevealValue.textContent = reviewSettings.autoReveal > 0 ? reviewSettings.autoReveal + " s" : "Off";
}
autoRevealSlider.value = reviewSettings.autoReveal;
showAutoRevealValue();
autoRevealSlider.addEventListener("input", function() {
    reviewSettings.autoReveal = parseInt(autoRevealSlider.value, 10) || 0;
    showAutoRevealValue();
    saveReviewSettings();
});

function resetReviewSettings() {
    reviewSettings = Object.assign({}, REVIEW_SETTING_DEFAULTS);
    Object.keys(REVIEW_SETTING_BOXES).forEach(function(key) {
        document.getElementById(REVIEW_SETTING_BOXES[key]).checked = reviewSettings[key];
    });
    autoRevealSlider.value = reviewSettings.autoReveal;
    showAutoRevealValue();
    try { localStorage.removeItem("switchreader-review-settings"); } catch (e) {}
}

// ── Reading a row ──────────────────────────────────────────────
// A row's L1 and L2 are lists of sentences. These helpers give a clean list.
function sentencesOf(value) {
    const list = Array.isArray(value) ? value : (value == null || value === "" ? [] : [value]);
    return list.map(function(s) { return String(s == null ? "" : s).trim(); }).filter(Boolean);
}
function rowSentences(unit, side) {
    return sentencesOf(side === "l1" ? unit.l1 : unit.l2);
}
function shortText(text, max) {
    return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

// A short fingerprint of a row's text. Passed marks are kept as fingerprints, so
// they still fit the right rows if rows are added to or removed from a lesson.
function hashString(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
function rowHash(unit) {
    return hashString(sentencesOf(unit.l1).join("\u0001") + "\u0002" + sentencesOf(unit.l2).join("\u0001"));
}

// ── Passed marks (kept per lesson, apart from the lessons themselves) ──
function passedKey(lessonId) { return "switchreader-passed-" + lessonId; }

function loadPassed(lessonId) {
    try {
        const stored = JSON.parse(localStorage.getItem(passedKey(lessonId)) || "null");
        return new Set(stored && Array.isArray(stored.passed) ? stored.passed : []);
    } catch (e) {
        return new Set();
    }
}
function savePassed(lessonId, set) {
    try {
        if (set.size === 0) localStorage.removeItem(passedKey(lessonId));
        else localStorage.setItem(passedKey(lessonId), JSON.stringify({ v: 1, passed: Array.from(set) }));
    } catch (e) {}
}
function clearPassedMarks(lessonId) {
    try { localStorage.removeItem(passedKey(lessonId)); } catch (e) {}
}

// ── Names used on screen ───────────────────────────────────────
// Language lessons say "Spanish" and "ES". Other lessons (quizzes) say "column A" and "A".
function sideName(lesson, side) {
    if (lesson.type === "other") return side === "l1" ? "column A" : "column B";
    return (side === "l1" ? lesson.l1Name : lesson.l2Name) || (side === "l1" ? "L1" : "L2");
}
function sideTag(lesson, side) {
    if (lesson.type === "other") return side === "l1" ? "A" : "B";
    return String((side === "l1" ? lesson.l1Code : lesson.l2Code) || "").split("-")[0].toUpperCase();
}
function reviewStyleNote(lesson, style) {
    if (lesson.type === "other") {
        if (style === "produce") return "You see column A (the question). Say or recall column B, then check.";
        if (style === "read") return "You see column A (the question). Think of column B silently, then check.";
        return "You hear column A (the question) with the text hidden. The answer shows columns A and B together.";
    }
    const l1 = sideName(lesson, "l1");
    const l2 = sideName(lesson, "l2");
    if (style === "produce") return "You see the " + l1 + ". Say it in " + l2 + ", then check.";
    if (style === "read") return "You see the " + l2 + ". Work out the " + l1 + ", then check.";
    return "You hear the " + l2 + " with the text hidden. The answer shows " + l1 + " and " + l2 + " together.";
}

// ── The start box ──────────────────────────────────────────────
const REVIEW_PREFS_KEY = "switchreader-review-prefs";
let reviewSetup = null;       // { lessonId, which, from, to, count, order, style }

function loadReviewPrefs() {
    const prefs = { which: "unpassed", count: 20, order: "random", style: "produce" };
    try {
        const s = JSON.parse(localStorage.getItem(REVIEW_PREFS_KEY) || "{}");
        if (["unpassed", "range", "all", "bookmarks"].indexOf(s.which) !== -1) prefs.which = s.which;
        if ([0, 10, 20, 50].indexOf(s.count) !== -1) prefs.count = s.count;
        if (["random", "order"].indexOf(s.order) !== -1) prefs.order = s.order;
        if (REVIEW_STYLES[s.style]) prefs.style = s.style;
    } catch (e) {}
    return prefs;
}
function saveReviewPrefs() {
    try {
        const choices = reviewSetup.which === "search"
            ? Object.assign(loadReviewPrefs(), { style: reviewSetup.style })   // a search review leaves your usual choices alone
            : { which: reviewSetup.which, count: reviewSetup.count,
                order: reviewSetup.order, style: reviewSetup.style };
        localStorage.setItem(REVIEW_PREFS_KEY, JSON.stringify(choices));
    } catch (e) {}
}

// Which row (1, 2, 3...) you last reached in a lesson, or null if you have not read it.
function readingRowOf(lesson) {
    const place = readLessonPosition(lesson.id);
    if (!place || typeof place.sentence !== "number") return null;
    let counter = 0;
    for (let i = 0; i < lesson.units.length; i++) {
        const n = Array.isArray(lesson.units[i].l2) ? lesson.units[i].l2.length : 1;
        if (place.sentence < counter + n) return i + 1;
        counter += n;
    }
    return lesson.units.length;
}

// What is in a lesson for a style: rows with text on the question side, and which are passed.
function reviewCounts(lesson, style) {
    const info = reviewStyleInfo(style, lesson);
    const passed = loadPassed(lesson.id);
    const usable = [];
    const hashes = [];
    let passedTotal = 0;
    lesson.units.forEach(function(unit, i) {
        const hash = rowHash(unit);
        hashes.push(hash);
        if (passed.has(hash)) passedTotal++;
        if (rowSentences(unit, info.q).length > 0) usable.push(i);
    });
    return { total: lesson.units.length, usable: usable, hashes: hashes, passed: passed, passedTotal: passedTotal };
}

// The From and To boxes as safe numbers (kept inside the lesson, From never above To).
function reviewRangeBounds(lesson) {
    const total = lesson.units.length;
    let from = parseInt(reviewSetup.from, 10);
    let to = parseInt(reviewSetup.to, 10);
    if (isNaN(from)) from = 1;
    if (isNaN(to)) to = total;
    from = Math.max(1, Math.min(from, total));
    to = Math.max(1, Math.min(to, total));
    if (from > to) { const swap = from; from = to; to = swap; }
    return { from: from, to: to };
}

// ── Bookmark sections: a bookmark's section runs from its row to the row before the next bookmark
// (the last one runs to the end of the lesson). Rows before the first bookmark are in no section.
// Several bookmarks on one row make one section. Review piles have no bookmarks, so no sections.
function bookmarkSections(lesson) {
    if (!lesson || lesson.pile) return [];
    const total = lesson.units.length;
    const starts = [];
    loadBookmarks(lesson.id).sort(function(a, b) { return a.row - b.row; }).forEach(function(mark) {
        if (mark.row >= total) return;
        const last = starts[starts.length - 1];
        if (last && last.row === mark.row) last.labels.push(mark.label);
        else starts.push({ row: mark.row, labels: [mark.label] });
    });
    return starts.map(function(start, i) {
        return { from: start.row, to: (i + 1 < starts.length ? starts[i + 1].row : total) - 1, label: start.labels.join(" / ") };
    });
}

function reviewSectionsKey(lessonId) { return "switchreader-rvsec-" + lessonId; }

// The sections you ticked last time in this lesson (by the row each starts at). Ticks for a
// bookmark that no longer exists are ignored.
function loadReviewSections(lesson) {
    const valid = new Set(bookmarkSections(lesson).map(function(sec) { return sec.from; }));
    try {
        const stored = JSON.parse(localStorage.getItem(reviewSectionsKey(lesson.id)) || "[]");
        return (Array.isArray(stored) ? stored : []).filter(function(row) { return valid.has(row); });
    } catch (e) {
        return [];
    }
}

function saveReviewSections(lessonId, rows) {
    try {
        if (rows.length === 0) localStorage.removeItem(reviewSectionsKey(lessonId));
        else localStorage.setItem(reviewSectionsKey(lessonId), JSON.stringify(rows));
    } catch (e) {}
}

// The rows the choice offers (before "how many" is applied).
function reviewPoolRows(lesson, setup) {
    const counts = reviewCounts(lesson, setup.style);
    if (setup.which === "search") {
        const found = new Set(setup.rows || []);
        return counts.usable.filter(function(i) { return found.has(i); });
    }
    if (setup.which === "bookmarks") {
        const wanted = new Set(setup.sections || []);
        const chosen = bookmarkSections(lesson).filter(function(sec) { return wanted.has(sec.from); });
        return counts.usable.filter(function(i) {
            return chosen.some(function(sec) { return i >= sec.from && i <= sec.to; });
        });
    }
    if (setup.which === "unpassed") {
        return counts.usable.filter(function(i) { return !counts.passed.has(counts.hashes[i]); });
    }
    if (setup.which === "range") {
        const bounds = reviewRangeBounds(lesson);
        return counts.usable.filter(function(i) { return i >= bounds.from - 1 && i <= bounds.to - 1; });
    }
    return counts.usable.slice();
}

// Take the chosen number of rows, shuffled or in order.
function pickReviewRows(pool, count, order) {
    let rows = pool.slice();
    if (order === "random") {
        for (let i = rows.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const swap = rows[i]; rows[i] = rows[j]; rows[j] = swap;
        }
    }
    if (count > 0 && rows.length > count) rows = rows.slice(0, count);
    if (order !== "random") rows.sort(function(a, b) { return a - b; });
    return rows;
}

// While the range comes from "Start here" / "End here" (or is the default), it is as long as
// "How many" says, and changes when "How many" does. Typing in the boxes takes it over.
// "All" means to the end of the lesson (Start here) or from the beginning of it (End here).
function applyLinkedRange(lesson) {
    const s = reviewSetup;
    if (!s || !s.linked) return;
    const total = lesson.units.length;
    const row = s.linked.row;
    if (s.linked.kind === "start") {
        s.from = row;
        s.to = s.count > 0 ? Math.min(row + s.count - 1, total) : total;
    } else {
        s.to = row;
        s.from = s.count > 0 ? Math.max(1, row - s.count + 1) : 1;
    }
    reviewFromInput.value = s.from;
    reviewToInput.value = s.to;
}

function openReviewPanel(lessonId, prefill) {
    const lesson = library.find(function(l) { return l.id === lessonId; });
    if (!lesson) return;
    if (!lesson.units || lesson.units.length === 0) {
        showMessage("Nothing to review", "This lesson has no rows.");
        return;
    }
    const prefs = loadReviewPrefs();
    if (prefs.style === "listen" && !speechSupported) prefs.style = "produce";
    if (prefill) {
        // opened from the results screen: start from the choices that were just used
        reviewSetup = {
            lessonId: lessonId, which: prefill.which, count: prefill.count, order: prefill.order, style: prefill.style,
            from: prefill.from, to: prefill.to, linked: prefill.linked || null, rows: prefill.rows,
            sections: Array.isArray(prefill.sections) ? prefill.sections.slice() : loadReviewSections(lesson)
        };
        reviewFromInput.value = isNaN(reviewSetup.from) ? "" : reviewSetup.from;
        reviewToInput.value = isNaN(reviewSetup.to) ? "" : reviewSetup.to;
    } else {
        reviewSetup = {
            lessonId: lessonId, which: prefs.which, count: prefs.count, order: prefs.order, style: prefs.style,
            from: 1, to: 1, linked: { kind: "start", row: 1 },
            sections: loadReviewSections(lesson)
        };
        applyLinkedRange(lesson);
    }
    if (reviewSetup.which === "bookmarks" && bookmarkSections(lesson).length === 0) reviewSetup.which = "unpassed";
    document.getElementById("review-listen-chip").hidden = !speechSupported;
    renderReviewPanel();
    reviewPanel.hidden = false;
}

function renderReviewPanel() {
    const s = reviewSetup;
    if (!s) return;
    const lesson = library.find(function(l) { return l.id === s.lessonId; });
    if (!lesson) return;
    const info = reviewStyleInfo(s.style, lesson);
    const counts = reviewCounts(lesson, s.style);
    const notPassed = counts.usable.filter(function(i) { return !counts.passed.has(counts.hashes[i]); });
    const bounds = reviewRangeBounds(lesson);
    const inRange = counts.usable.filter(function(i) { return i >= bounds.from - 1 && i <= bounds.to - 1; });
    const rows = function(n) { return n + (n === 1 ? " row" : " rows"); };

    document.getElementById("review-lesson-name").textContent = lesson.title;
    document.getElementById("review-counts").textContent =
        rows(counts.total) + (counts.passedTotal > 0 ? " · " + counts.passedTotal + " passed" : "");

    document.getElementById("review-count-unpassed").textContent = notPassed.length > 0 ? rows(notPassed.length) : "all passed";
    document.getElementById("review-count-range").textContent = rows(inRange.length);
    document.getElementById("review-count-all").textContent = rows(counts.usable.length);

    // Search results: only for a review started from the search screen
    document.getElementById("review-choice-search").hidden = !s.rows;
    if (s.rows) document.getElementById("review-count-search").textContent =
        rows(reviewPoolRows(lesson, Object.assign({}, s, { which: "search" })).length);

    // Bookmarks: only for a lesson that has some
    const sections = bookmarkSections(lesson);
    document.getElementById("review-choice-bookmarks").hidden = (sections.length === 0);
    if (s.which === "bookmarks" && sections.length === 0) s.which = "unpassed";
    const bookmarkPool = reviewPoolRows(lesson, Object.assign({}, s, { which: "bookmarks" }));
    document.getElementById("review-count-bookmarks").textContent = s.sections.length === 0 ? "none ticked" : rows(bookmarkPool.length);

    document.querySelectorAll("#review-which .review-choice").forEach(function(button) {
        const on = button.dataset.which === s.which;
        button.classList.toggle("on", on);
        button.setAttribute("aria-pressed", on ? "true" : "false");
    });

    // The sections box: one tick box for each bookmarked section
    document.getElementById("review-sections").hidden = (s.which !== "bookmarks");
    if (s.which === "bookmarks") renderReviewSections(sections);

    // The range box: what it covers, and the shortcuts from your reading place
    document.getElementById("review-range").hidden = (s.which !== "range");
    if (s.which === "range") {
        let preview;
        if (info.hidden) {
            preview = "Rows " + bounds.from + " to " + bounds.to + ". The text stays hidden in Listen.";
        } else {
            const line = function(n) {
                const text = rowFlatText(lesson.units[n - 1], info.q);
                return '<div><span class="review-row-number">' + n + "</span>" + escapeHtml(shortText(text, 60)) + "</div>";
            };
            preview = line(bounds.from) + (bounds.to !== bounds.from ? line(bounds.to) : "");
        }
        document.getElementById("review-preview").innerHTML = preview;

        const here = readingRowOf(lesson);
        reviewStartHere.hidden = (here === null);
        reviewEndHere.hidden = (here === null);
        if (here !== null) {
            reviewStartHere.textContent = "Start here (row " + here + ")";
            reviewEndHere.textContent = "End here (row " + here + ")";
            reviewStartHere.dataset.row = here;
            reviewEndHere.dataset.row = here;
        }
    }

    document.getElementById("review-allpassed").hidden =
        !(s.which === "unpassed" && notPassed.length === 0 && counts.usable.length > 0);

    document.querySelectorAll("#review-count .review-chip").forEach(function(button) {
        button.classList.toggle("on", parseInt(button.dataset.count, 10) === s.count);
    });
    document.querySelectorAll("#review-order .review-chip").forEach(function(button) {
        button.classList.toggle("on", button.dataset.order === s.order);
    });
    document.querySelectorAll("#review-style .review-chip").forEach(function(button) {
        button.classList.toggle("on", button.dataset.style === s.style);
    });
    document.getElementById("review-style-note").textContent = reviewStyleNote(lesson, s.style);

    const skipped = counts.total - counts.usable.length;
    const skippedNote = document.getElementById("review-skipped");
    skippedNote.hidden = (skipped === 0);
    skippedNote.textContent = skipped + (skipped === 1 ? " row has" : " rows have") +
        " nothing on the question side, so " + (skipped === 1 ? "it is" : "they are") + " left out in this style.";

    document.getElementById("review-clear-link").hidden = (counts.passedTotal === 0);
}

function renderReviewSections(sections) {
    const list = document.getElementById("review-sections-list");
    const scroll = list.scrollTop;
    const ticked = new Set(reviewSetup.sections);
    list.textContent = "";
    sections.forEach(function(sec) {
        const count = sec.to - sec.from + 1;
        const line = document.createElement("label");
        line.className = "review-section";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.className = "review-tick";
        box.dataset.from = String(sec.from);
        box.checked = ticked.has(sec.from);
        const text = document.createElement("span");
        text.className = "review-section-text";
        const name = document.createElement("span");
        name.className = "review-section-label";
        name.textContent = sec.label;
        const meta = document.createElement("span");
        meta.className = "review-section-meta";
        meta.textContent = (count === 1 ? "row " + (sec.from + 1) : "rows " + (sec.from + 1) + "\u2013" + (sec.to + 1)) +
                           " \u00b7 " + count + (count === 1 ? " row" : " rows");
        text.appendChild(name);
        text.appendChild(meta);
        line.appendChild(box);
        line.appendChild(text);
        list.appendChild(line);
    });
    list.scrollTop = scroll;
}

document.getElementById("review-sections-list").addEventListener("change", function(event) {
    const box = event.target.closest("input[data-from]");
    if (!box || !reviewSetup) return;
    const from = parseInt(box.dataset.from, 10);
    const rowsTicked = new Set(reviewSetup.sections);
    if (box.checked) rowsTicked.add(from); else rowsTicked.delete(from);
    reviewSetup.sections = [...rowsTicked].sort(function(a, b) { return a - b; });
    saveReviewSections(reviewSetup.lessonId, reviewSetup.sections);
    renderReviewPanel();
});

// Clicks inside the start box
reviewPanel.addEventListener("click", function(event) {
    if (event.target === reviewPanel) { reviewPanel.hidden = true; return; }     // tap outside the card
    const s = reviewSetup;
    if (!s) return;
    const lesson = library.find(function(l) { return l.id === s.lessonId; });
    if (!lesson) return;

    const choice = event.target.closest(".review-choice");
    if (choice) { s.which = choice.dataset.which; renderReviewPanel(); return; }

    const chip = event.target.closest(".review-chip");
    if (chip) {
        if (chip.dataset.count !== undefined) { s.count = parseInt(chip.dataset.count, 10); applyLinkedRange(lesson); }
        if (chip.dataset.order !== undefined) s.order = chip.dataset.order;
        if (chip.dataset.style !== undefined) s.style = chip.dataset.style;
        renderReviewPanel();
        return;
    }

    if (event.target.closest("#review-sections-all") || event.target.closest("#review-sections-none")) {
        s.sections = event.target.closest("#review-sections-all") ? bookmarkSections(lesson).map(function(sec) { return sec.from; }) : [];
        saveReviewSections(lesson.id, s.sections);
        renderReviewPanel();
        return;
    }
    if (event.target.closest("#review-start-here")) {
        s.linked = { kind: "start", row: parseInt(reviewStartHere.dataset.row, 10) };
        applyLinkedRange(lesson);
        renderReviewPanel();
        return;
    }
    if (event.target.closest("#review-end-here")) {
        s.linked = { kind: "end", row: parseInt(reviewEndHere.dataset.row, 10) };
        applyLinkedRange(lesson);
        renderReviewPanel();
        return;
    }
    if (event.target.closest("#review-clear-link")) {
        if (confirm('Clear the passed marks for "' + lesson.title + '"?\n\nThe lesson itself is not changed.')) {
            clearPassedMarks(lesson.id);
            renderReviewPanel();
        }
        return;
    }
    if (event.target.closest("#review-start")) { startReviewFromPanel(); return; }
    if (event.target.closest("#review-close")) { reviewPanel.hidden = true; return; }
});

reviewFromInput.addEventListener("input", function() {
    if (!reviewSetup) return;
    reviewSetup.linked = null;
    reviewSetup.from = reviewFromInput.value === "" ? NaN : parseInt(reviewFromInput.value, 10);
    renderReviewPanel();
});
reviewToInput.addEventListener("input", function() {
    if (!reviewSetup) return;
    reviewSetup.linked = null;
    reviewSetup.to = reviewToInput.value === "" ? NaN : parseInt(reviewToInput.value, 10);
    renderReviewPanel();
});

function startReviewFromPanel() {
    const s = reviewSetup;
    const lesson = library.find(function(l) { return l.id === s.lessonId; });
    if (!lesson) return;
    const pool = reviewPoolRows(lesson, s);
    if (pool.length === 0) {
        showMessage("Nothing to review",
            s.which === "unpassed" ? "All the rows are already passed. Choose a range or all rows, or clear the passed marks to start again."
            : s.which === "range" ? "There are no rows to use in that range."
            : s.which === "bookmarks" ? (s.sections.length === 0 ? "Tick one or more bookmarked sections first."
                                                                  : "The ticked sections have no rows that can be used in this style.")
            : "No rows in this lesson can be used in this style.");
        return;
    }
    if (s.which === "range") {                       // show the safe numbers that were used
        const bounds = reviewRangeBounds(lesson);
        s.from = bounds.from; s.to = bounds.to;
        reviewFromInput.value = s.from; reviewToInput.value = s.to;
    }
    saveReviewPrefs();
    reviewPanel.hidden = true;
    const rows = pickReviewRows(pool, s.count, s.order);
    if (review) restartReview(lesson, s, rows);            // opened from the results screen
    else beginReview(lesson, s, rows);
}

// ── Speaking (a small speaker of its own; the reader's speech is not used here) ──
let reviewSpeechId = 0;

function stopReviewSpeech() {
    reviewSpeechId++;
    if (!speechSupported) return;
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending) synth.cancel();
}

// Says each sentence in turn. side "l1" uses the phone's automatic voice for that
// language; side "l2" uses the voice chosen in Settings. Speed is the shared speed.
function speakReviewSentences(sentences, side, onDone) {
    if (!speechSupported || !currentBook || sentences.length === 0) { if (onDone) onDone(); return; }
    stopReviewSpeech();
    const myId = reviewSpeechId;
    let index = 0;
    let attempt = 0;

    function next() {
        if (myId !== reviewSpeechId || index >= sentences.length) return;
        const utterance = new SpeechSynthesisUtterance(sentences[index]);
        utterance.lang = side === "l1" ? currentBook.l1Code : currentBook.l2Code;
        if (side === "l2" && selectedTtsVoiceURI) {
            const voice = availableTtsVoices.find(function(v) { return v.voiceURI === selectedTtsVoiceURI; });
            if (voice) utterance.voice = voice;
        }
        utterance.rate = side === "l1" ? ttsSpeedL1 : ttsSpeed;
        let started = false;
        let live = utterance;

        utterance.onstart = function() { started = true; };
        utterance.onend = function() {
            if (myId !== reviewSpeechId || live !== utterance) return;
            index++;
            attempt = 0;
            if (index >= sentences.length) { if (onDone) onDone(); return; }
            next();
        };
        utterance.onerror = function(event) {
            if (myId !== reviewSpeechId || live !== utterance) return;
            if ((event.error === "interrupted" || event.error === "canceled") && attempt < 2) {
                attempt++;
                setTimeout(next, 200);
            } else if (onDone) {
                onDone();                      // speech failed: do not leave the card waiting
            }
        };
        window.speechSynthesis.speak(utterance);

        // Android sometimes swallows the first sentence after a cancel: try once more
        setTimeout(function() {
            if (myId !== reviewSpeechId || started || live !== utterance) return;
            const synth = window.speechSynthesis;
            if (synth.speaking && !synth.pending) return;
            if (attempt < 2) {
                attempt++;
                live = null;
                synth.cancel();
                setTimeout(next, 200);
            } else if (onDone) {
                onDone();
            }
        }, 700);
    }
    next();
}

// ── The session ────────────────────────────────────────────────
let review = null;

function reviewLesson() {
    return review ? library.find(function(l) { return l.id === review.lessonId; }) : null;
}
function reviewIsPile(lesson) { return !!(lesson && lesson.pile); }

// ── Showing the answer by itself ───────────────────────────────
let reviewAutoTimer = null;
function clearAutoReveal() {
    clearTimeout(reviewAutoTimer);
    reviewAutoTimer = null;
}
// Starts the countdown (if one is set). Called once the question has been read, or at
// once when the question is not spoken.
function scheduleAutoReveal() {
    clearAutoReveal();
    const r = review;
    if (!r || r.stage !== "question" || !(reviewSettings.autoReveal > 0)) return;
    const pos = r.pos;
    reviewAutoTimer = setTimeout(function() {
        reviewAutoTimer = null;
        if (review === r && r.stage === "question" && r.pos === pos) reviewReveal();
    }, reviewSettings.autoReveal * 1000);
}

function reviewHearQuestion() {
    const r = review;
    const unit = r ? reviewCurrentUnit() : null;
    if (!unit || r.stage !== "question") return;
    const info = reviewStyleInfo(r.style, reviewLesson());
    clearAutoReveal();
    speakReviewSentences(rowSentences(unit, info.q), info.q, scheduleAutoReveal);
}

// ── Short tones for earbud presses (so you know it registered without looking) ──
let reviewAudioCtx = null;
function reviewAudio() {
    if (!reviewAudioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) reviewAudioCtx = new AudioCtx();
    }
    if (reviewAudioCtx && reviewAudioCtx.state === "suspended") reviewAudioCtx.resume();
    return reviewAudioCtx;
}
// Each note: [pitch in Hz, start in s, length in s, loudness, wave shape].
// Low pitches sound quiet on a phone, so Fail is higher, fuller (a triangle wave) and louder.
const REVIEW_TONES = {
    reveal: [[560, 0, 0.09, 0.25, "sine"]],
    pass:   [[660, 0, 0.10, 0.30, "sine"], [880, 0.11, 0.16, 0.30, "sine"]],
    fail:   [[300, 0, 0.32, 0.60, "triangle"]],
    undo:   [[520, 0, 0.09, 0.28, "sine"], [400, 0.10, 0.12, 0.28, "sine"]]
};
function playReviewTone(kind) {
    if (!reviewSettings.tones) return;
    const audio = reviewAudio();
    if (!audio) return;
    const now = audio.currentTime;
    REVIEW_TONES[kind].forEach(function(note) {
        const oscillator = audio.createOscillator();
        const volume = audio.createGain();
        oscillator.type = note[4];
        oscillator.frequency.value = note[0];
        volume.gain.setValueAtTime(0.0001, now + note[1]);
        volume.gain.exponentialRampToValueAtTime(note[3], now + note[1] + 0.01);
        volume.gain.exponentialRampToValueAtTime(0.0001, now + note[1] + note[2]);
        oscillator.connect(volume);
        volume.connect(audio.destination);
        oscillator.start(now + note[1]);
        oscillator.stop(now + note[1] + note[2] + 0.02);
    });
}

// Earbud presses in Review. One press is "forward" (show the answer, then pass), two is
// "hear it again" on a question and Fail on an answer, three is Undo. (The tones are made by
// the actions themselves, so they sound the same for swipes, buttons and earbuds.)
function reviewEarbud(presses) {
    const r = review;
    if (!r) return;
    if (r.stage === "question") {
        if (presses === 1) reviewReveal();
        else if (presses === 2) reviewHearQuestion();
        else if (r.pos > 0) reviewUndo();
    } else if (r.stage === "answer") {
        if (presses === 1) reviewGrade("pass");
        else if (presses === 2) reviewGrade("fail");
        else if (r.pos > 0) reviewUndo();
    } else if (r.stage === "results" && presses === 3 && r.pos > 0 && !r.noUndo) {
        reviewUndo();
    }
}

// ── Keeping the screen on (speech stops when the screen turns off) ──
let reviewWakeLock = null;
async function reviewKeepAwake(on) {
    try {
        if (on) {
            if (!("wakeLock" in navigator) || reviewWakeLock) return;
            reviewWakeLock = await navigator.wakeLock.request("screen");
            reviewWakeLock.addEventListener("release", function() { reviewWakeLock = null; });
        } else if (reviewWakeLock) {
            const lock = reviewWakeLock;
            reviewWakeLock = null;
            await lock.release();
        }
    } catch (e) {
        reviewWakeLock = null;
    }
}
// The phone drops the lock when the page is hidden: take it again when you come back
document.addEventListener("visibilitychange", function() {
    if (document.visibilityState === "visible" && review && reviewSettings.keepAwake) reviewKeepAwake(true);
});

function makeReviewSession(lesson, setup, rows, source) {
    return {
        lessonId: lesson.id, style: setup.style, which: setup.which,
        setup: Object.assign({}, setup),                  // kept, so "Review again" can use the same choices
        source: source,
        rows: rows, pos: 0, stage: "question", round: 1,
        grades: [], newMark: [], unmarked: [],
        r1Pass: new Set(), r1Fail: new Set(), pileAddedRows: new Set(),
        autoAdded: [], autoCount: 0, revealedAt: 0,
        notice: "", changedLesson: false, pileGone: false
    };
}

// Starts another review from the results screen. The screen and the Back button stay as they are.
function restartReview(lesson, setup, rows) {
    const old = review;
    clearAutoReveal();
    stopReviewSpeech();
    review = makeReviewSession(lesson, setup, rows, old ? old.source : "home");
    if (old) review.changedLesson = old.changedLesson;   // so the reading screen reloads if a pile changed
    renderReviewCard();
    reviewSpeakQuestion();
}

function reviewAgain() {
    const r = review;
    const lesson = reviewLesson();
    if (!r || !lesson) return;
    const pool = reviewPoolRows(lesson, r.setup);
    if (pool.length === 0) {
        showMessage("Nothing to review", "There are no rows left for these choices. Use Review options to choose others.");
        return;
    }
    restartReview(lesson, r.setup, pickReviewRows(pool, r.setup.count, r.setup.order));
}

function beginReview(lesson, setup, rows) {
    const fromReader = !readerScreen.hidden && currentLessonId === lesson.id;
    exitReadCopy(true);
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = false;
    if (!fromReader) {
        // No need to open the reader: just load this lesson's language, settings and voices.
        currentBook = { id: lesson.id, l2Code: lesson.l2Code, l2Name: lesson.l2Name, l1Code: lesson.l1Code, l1Name: lesson.l1Name };
        applyLanguageSettings(false);
        populateTtsVoices();
        updateSettingsAvailability();
    }
    review = makeReviewSession(lesson, setup, rows, fromReader ? "reader" : "home");
    earbudStart();                                    // earbud buttons (if switched on) now control the review
    reviewKeepAwake(reviewSettings.keepAwake);
    if (reviewSettings.tones) reviewAudio();          // made now, while the Start tap counts as a touch
    pushScreenState({ view: "review" }, "#review");
    homeScreen.hidden = true;
    readerScreen.hidden = true;
    reviewScreen.hidden = false;
    document.body.classList.remove("on-home");
    renderReviewCard();
    reviewSpeakQuestion();
}

// A row's text on one line of plain words (used in previews and lists)
function rowFlatText(unit, side) {
    return rowSentences(unit, side).join(" ").replace(/\s+/g, " ").trim();
}

// Text of a card side, shown as the row is: one block that flows, with any line breaks
// from the spreadsheet cell kept. Same colouring as the reading screen.
function reviewTextHtml(sentences, side, lesson) {
    const code = String(side === "l1" ? lesson.l1Code : lesson.l2Code || "");
    const colourJapanese = japaneseHighlightEnabled && /^ja(-|$)/i.test(code);
    const colourRussian = russianColourEnabled && /^ru(-|$)/i.test(code);
    const colourSpanish = spanishColour.enabled && /^es(-|$)/i.test(code);
    const colourItalian = italianColour.enabled && /^it(-|$)/i.test(code);
    const colourPortuguese = portugueseColour.enabled && /^pt(-|$)/i.test(code);
    const colourFrench = frenchColour.enabled && /^fr(-|$)/i.test(code);
    const colourGerman = germanColour.enabled && /^de(-|$)/i.test(code);
    const colourKorean = koreanColour.enabled && /^ko(-|$)/i.test(code);
    const colourEnglish = englishColourFor(side === "l1" ? "l1" : "l2") && /^en(-|$)/i.test(code);
    const text = sentences.join(" ");
    const inner = colourJapanese ? highlightJapanese(text)
                : colourRussian ? highlightRussian(text, false)
                : colourSpanish ? highlightSpanish(text)
                : colourItalian ? highlightItalian(text)
                : colourPortuguese ? highlightPortuguese(text)
                : colourFrench ? highlightFrench(text)
                : colourGerman ? highlightGerman(text)
                : colourKorean ? highlightKorean(text)
                : colourEnglish ? highlightEnglish(text)
                : escapeHtml(text);
    return '<p lang="' + escapeHtml(code) + '">' + breakLines(inner, text, code) + "</p>";
}

function reviewQuestionIsSpoken(style) {
    return REVIEW_STYLES[style].hidden || (style === "produce" ? reviewSettings.produceQuestion : reviewSettings.readQuestion);
}
function reviewAnswerIsSpoken(style) {
    return style === "produce" ? reviewSettings.produceAnswer
         : style === "read" ? reviewSettings.readAnswer
         : reviewSettings.listenAnswer;
}

function reviewCurrentUnit() {
    const lesson = reviewLesson();
    return lesson ? lesson.units[review.rows[review.pos]] : null;
}

function reviewSpeakQuestion() {
    const r = review;
    if (!r || r.stage !== "question") return;
    clearAutoReveal();
    if (!reviewQuestionIsSpoken(r.style)) { scheduleAutoReveal(); return; }
    const unit = reviewCurrentUnit();
    const info = reviewStyleInfo(r.style, reviewLesson());
    if (unit) speakReviewSentences(rowSentences(unit, info.q), info.q, scheduleAutoReveal);
}
function reviewSpeakAnswer() {
    const r = review;
    if (!r || r.stage !== "answer" || !reviewAnswerIsSpoken(r.style)) return;
    const unit = reviewCurrentUnit();
    const info = reviewStyleInfo(r.style, reviewLesson());
    if (unit) speakReviewSentences(rowSentences(unit, info.a), info.a);
}

// Small arrows that show which way to swipe
const ARROW_RIGHT = '<svg class="review-arrow" width="14" height="12" viewBox="0 0 14 12" aria-hidden="true"><path d="M1 6h11M8 2l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const TRIANGLE_RIGHT = '<svg class="review-arrow" width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><path d="M1 1l8 5-8 5z" fill="currentColor"/></svg>';
const TRIANGLE_LEFT = '<svg class="review-arrow" width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><path d="M9 1L1 6l8 5z" fill="currentColor"/></svg>';

// The coloured note that confirms a Pass or Fail. It fades by itself and never blocks anything.
function reviewSplash(text, kind) {
    const splash = document.getElementById("review-splash");
    splash.textContent = text;
    splash.className = "review-splash " + kind;
    void splash.offsetWidth;                // lets the animation start again
    splash.classList.add("show");
}

function reviewUndoHtml() {
    return (review.pos > 0 && !review.noUndo) ? '<button type="button" class="review-link review-undo" data-review="undo">Undo</button>' : "";
}

function renderReviewCard() {
    const r = review;
    if (!r) return;
    if (r.pos >= r.rows.length) { renderReviewResults(); return; }
    const lesson = reviewLesson();
    const unit = reviewCurrentUnit();
    const info = reviewStyleInfo(r.style, reviewLesson());
    const qSentences = rowSentences(unit, info.q);
    const aSentences = rowSentences(unit, info.a);
    const size = parseFloat(readingArea.style.fontSize) || 22;
    const bigStyle = "font-size:" + size + "px;line-height:" + (readingArea.style.lineHeight || 1.85);
    const smallStyle = "font-size:" + Math.max(14, Math.round(size * 0.72)) + "px;line-height:1.6";
    const retry = r.round > 1 ? "Retry · " : "";

    reviewProgress.textContent = (r.pos + 1) + " / " + r.rows.length;

    if (r.stage === "question") {
        let body;
        if (info.hidden) {
            body = '<div class="review-listen">' +
                   '<svg width="64" height="64" aria-hidden="true"><use href="#i-headphones"/></svg>' +
                   '<div class="review-listen-label">' + retry + "Listening: " + escapeHtml(sideName(lesson, info.q)) + "</div>" +
                   '<button type="button" class="review-link review-hear" data-review="hear-question">Hear again</button></div>';
        } else {
            body = '<div class="review-side-label">' + retry + "Question · " + escapeHtml(sideTag(lesson, info.q)) + "</div>" +
                   '<div class="review-text" style="' + bigStyle + '">' + reviewTextHtml(qSentences, info.q, lesson) + "</div>" +
                   (reviewQuestionIsSpoken(r.style) ? '<button type="button" class="review-link review-hear" data-review="hear-question">Hear again</button>' : "");
        }
        reviewBody.innerHTML = '<div class="review-inner">' + body + "</div>";
        reviewActions.innerHTML = '<div class="review-hint">Tap anywhere, or swipe right</div>' +
            '<button type="button" class="sheet-button" data-review="reveal">Show answer' + ARROW_RIGHT + "</button>" + reviewUndoHtml();
    } else {
        reviewBody.innerHTML = '<div class="review-inner">' +
            '<div class="review-text review-q-small" style="' + smallStyle + '">' + reviewTextHtml(qSentences, info.q, lesson) + "</div>" +
            '<div class="review-divider"></div>' +
            '<div class="review-side-label">' + retry + "Answer · " + escapeHtml(sideTag(lesson, info.a)) + "</div>" +
            '<div class="review-text" style="' + bigStyle + '">' + reviewTextHtml(aSentences, info.a, lesson) + "</div>" +
            '<button type="button" class="review-link review-hear" data-review="hear-l2">Hear it in ' + escapeHtml(sideName(lesson, "l2")) + "</button></div>";
        const swipeOn = reviewSettings.swipe;
        reviewActions.innerHTML = '<div class="review-grade">' +
            '<button type="button" class="sheet-button review-fail" data-review="fail">' + (swipeOn ? TRIANGLE_LEFT : "") + "Fail</button>" +
            '<button type="button" class="sheet-button review-pass" data-review="pass">Pass' + (swipeOn ? TRIANGLE_RIGHT : "") + "</button></div>" + reviewUndoHtml();
    }
    reviewBody.scrollTop = 0;
}

function reviewReveal() {
    const r = review;
    if (!r || r.stage !== "question") return;
    clearAutoReveal();
    stopReviewSpeech();
    r.stage = "answer";
    r.revealedAt = performance.now();
    renderReviewCard();
    playReviewTone("reveal");
    reviewSpeakAnswer();
}

function reviewGrade(result) {
    const r = review;
    if (!r || r.stage !== "answer") return;
    clearAutoReveal();
    const lesson = reviewLesson();
    const index = r.rows[r.pos];
    r.grades[r.pos] = result;
    r.newMark[r.pos] = false;
    r.unmarked[r.pos] = false;
    let pileNote = "";

    if (r.round === 1) {                               // only the first time round changes the marks
        const passed = loadPassed(lesson.id);
        const hash = rowHash(lesson.units[index]);
        if (result === "pass") {
            if (!passed.has(hash)) { passed.add(hash); r.newMark[r.pos] = true; }
            r.r1Pass.add(index);
            r.r1Fail.delete(index);
        } else {
            if (passed.has(hash)) { passed.delete(hash); r.unmarked[r.pos] = true; }   // failed again: back in the pool
            r.r1Fail.add(index);
            r.r1Pass.delete(index);
        }
        savePassed(lesson.id, passed);

        // "Add fails to the review pile automatically": the row goes in as soon as it is failed
        if (result === "fail" && reviewSettings.autoPile && !reviewIsPile(lesson)) {
            const added = addRowsToPile(lesson, [index]);
            if (added.ok) {
                r.pileAddedRows.add(index);
                if (added.added > 0) { r.autoAdded[r.pos] = true; r.autoCount++; pileNote = " · added to review pile"; }
                else pileNote = " · already in review pile";
            }
        }
    }
    reviewSplash(result === "pass" ? "Passed!" : "Failed" + pileNote, result);
    playReviewTone(result);

    stopReviewSpeech();
    r.pos++;
    r.stage = "question";
    r.notice = "";
    if (r.pos >= r.rows.length) {
        renderReviewResults();
    } else {
        renderReviewCard();
        reviewSpeakQuestion();
    }
}

function reviewUndo() {
    const r = review;
    if (!r || r.pos === 0) return;
    clearAutoReveal();
    const lesson = reviewLesson();
    r.pos--;
    const index = r.rows[r.pos];
    if (r.round === 1) {
        const passed = loadPassed(lesson.id);
        const hash = rowHash(lesson.units[index]);
        if (r.newMark[r.pos]) passed.delete(hash);
        if (r.unmarked[r.pos]) passed.add(hash);
        savePassed(lesson.id, passed);
        r.r1Pass.delete(index);
        r.r1Fail.delete(index);
        if (r.autoAdded[r.pos]) {
            removeRowFromPile(lesson, index);
            r.autoAdded[r.pos] = false;
            r.autoCount = Math.max(0, r.autoCount - 1);
            r.pileAddedRows.delete(index);
        }
    }
    r.grades[r.pos] = undefined;
    r.newMark[r.pos] = false;
    r.unmarked[r.pos] = false;
    r.stage = "answer";
    r.revealedAt = performance.now();
    r.notice = "";
    stopReviewSpeech();
    renderReviewCard();
    reviewSplash("Undone", "undo");
    playReviewTone("undo");
}

// ── Results ────────────────────────────────────────────────────
function reviewFailRows() {
    return review.rows.filter(function(index, i) { return review.grades[i] === "fail"; });
}

// Adds rows to the review pile for this lesson's language pair (made if it does not exist yet).
function addRowsToPile(source, rowIndexes) {
    const id = pileIdFor(source);
    let pile = library.find(function(l) { return l.id === id; });
    let created = false;
    if (!pile) {
        pile = {
            id: id,
            title: pileTitleFor(source),
            l2Code: source.l2Code, l2Name: source.l2Name,
            l1Code: source.l1Code, l1Name: source.l1Name,
            units: [], position: { page: 0, sentence: 0, mode: 1 },
            createdAt: Date.now(), pile: true
        };
        if (source.type === "other") {
            pile.type = "other";
            if (source.category) pile.category = source.category;
        }
        library.push(pile);
        created = true;
    }
    const asList = function(v) { return Array.isArray(v) ? v.slice() : (v ? [v] : []); };
    const keyOf = function(u) { return asList(u.l1).join("\u0001") + "\u0002" + asList(u.l2).join("\u0001"); };
    const have = new Set(pile.units.map(keyOf));
    const addedUnits = [];
    rowIndexes.forEach(function(index) {
        const unit = source.units[index];
        const copy = { l1: asList(unit.l1), l2: asList(unit.l2), l3: asList(unit.l3) };
        if (!have.has(keyOf(copy))) {
            pile.units.push(copy);
            addedUnits.push(copy);
            have.add(keyOf(copy));
        }
    });
    if (addedUnits.length > 0 && !saveLibrary()) {     // storage full: undo
        pile.units.length = pile.units.length - addedUnits.length;
        if (created) library = library.filter(function(l) { return l.id !== id; });
        return { ok: false, added: 0, already: 0 };
    }
    if (created && addedUnits.length === 0) library = library.filter(function(l) { return l.id !== id; });
    return { ok: true, added: addedUnits.length, already: rowIndexes.length - addedUnits.length };
}

// Takes one row back out of the review pile (used by Undo)
function removeRowFromPile(source, rowIndex) {
    const pile = library.find(function(l) { return l.id === pileIdFor(source); });
    if (!pile) return;
    const asList = function(v) { return Array.isArray(v) ? v.slice() : (v ? [v] : []); };
    const keyOf = function(u) { return asList(u.l1).join("\u0001") + "\u0002" + asList(u.l2).join("\u0001"); };
    const key = keyOf(source.units[rowIndex]);
    let at = -1;
    pile.units.forEach(function(unit, i) { if (keyOf(unit) === key) at = i; });
    if (at === -1) return;
    pile.units.splice(at, 1);
    if (pile.units.length === 0) library = library.filter(function(l) { return l.id !== pile.id; });
    saveLibrary();
}

function reviewAddFailsToPile(rowIndexes, automatic) {
    const r = review;
    const lesson = reviewLesson();
    const todo = rowIndexes.filter(function(i) { return !r.pileAddedRows.has(i); });
    if (todo.length === 0) return;
    const result = addRowsToPile(lesson, todo);
    if (!result.ok) {
        r.notice = "Not added: the phone's storage is full.";
        return;
    }
    todo.forEach(function(i) { r.pileAddedRows.add(i); });
    const noun = function(n) { return n + (n === 1 ? " fail" : " fails"); };
    r.notice = (automatic ? noun(result.added) + " added to the review pile." : noun(result.added) + " added to the review pile.") +
        (result.already > 0 ? " " + result.already + " already there." : "");
}

function reviewRemovePassedFromPile() {
    const r = review;
    const lesson = reviewLesson();
    if (!reviewIsPile(lesson) || r.r1Pass.size === 0) return;
    const gone = new Set(Array.from(r.r1Pass).map(function(i) { return rowHash(lesson.units[i]); }));
    const remaining = lesson.units.filter(function(unit) { return !gone.has(rowHash(unit)); });
    const removed = lesson.units.length - remaining.length;
    const before = library.slice();
    const oldUnits = lesson.units;
    const answeredNow = r.grades.filter(Boolean).length;
    const passesNow = r.grades.filter(function(g) { return g === "pass"; }).length;

    // Rows move up when others are removed: work out where each kept row ends up
    const newIndexOf = new Map();
    let kept = 0;
    oldUnits.forEach(function(unit, i) { if (!gone.has(rowHash(unit))) newIndexOf.set(i, kept++); });

    if (remaining.length === 0) {
        library = library.filter(function(l) { return l.id !== lesson.id; });
    } else {
        lesson.units = remaining;
    }
    if (!saveLibrary()) {
        library = before;
        lesson.units = oldUnits;
        r.notice = "Not removed: the phone's storage is full.";
        return;
    }
    // Keep the saved place and marks tidy
    try { localStorage.removeItem(positionKey(lesson.id)); } catch (e) {}
    const passed = loadPassed(lesson.id);
    gone.forEach(function(hash) { passed.delete(hash); });
    savePassed(lesson.id, passed);

    r.changedLesson = true;
    r.r1Pass = new Set();
    r.noUndo = true;                       // the rows are gone, so there is nothing to undo into
    r.rows = r.rows.map(function(i) { return newIndexOf.has(i) ? newIndexOf.get(i) : -1; });
    r.r1Fail = new Set(Array.from(r.r1Fail).filter(function(i) { return newIndexOf.has(i); }).map(function(i) { return newIndexOf.get(i); }));
    r.pileAddedRows = new Set();
    if (remaining.length === 0) {
        r.goneScore = passesNow + " / " + answeredNow;
        r.pileGone = true;
        r.notice = "All " + removed + " rows passed, so the review pile was removed.";
    } else {
        r.notice = removed + (removed === 1 ? " row" : " rows") + " removed from the pile.";
    }
}

// Shown when the whole review pile was passed and removed
function renderReviewGone() {
    const r = review;
    r.stage = "results";
    clearAutoReveal();
    stopReviewSpeech();
    reviewProgress.textContent = "Results";
    reviewBody.innerHTML = '<div class="review-inner">' +
        '<div class="review-score">' + escapeHtml(r.goneScore || "") + "</div>" +
        '<div class="review-score-sub">All passed!</div>' +
        '<div class="review-notice">' + escapeHtml(r.notice) + "</div></div>";
    reviewActions.innerHTML = '<div class="review-stack"><button type="button" class="sheet-button" data-review="done">Done</button></div>';
}

function renderReviewResults() {
    const r = review;
    const lesson = reviewLesson();
    if (r.pileGone || !lesson) { renderReviewGone(); return; }
    const info = reviewStyleInfo(r.style, reviewLesson());
    r.stage = "results";
    clearAutoReveal();
    stopReviewSpeech();

    const isPile = reviewIsPile(lesson);
    if (r.round === 1 && !isPile && r.autoCount > 0 && !r.notice) {
        r.notice = r.autoCount + (r.autoCount === 1 ? " fail" : " fails") + " added to the review pile.";
    }

    const answered = r.grades.filter(Boolean).length;
    const passes = r.grades.filter(function(g) { return g === "pass"; }).length;
    const failRows = reviewFailRows();
    const stoppedEarly = r.pos < r.rows.length;
    const sub = stoppedEarly ? "Stopped after " + answered + " of " + r.rows.length + " cards"
              : failRows.length === 0 ? "All passed!"
              : failRows.length + (failRows.length === 1 ? " to practise" : " to practise");

    const counts = reviewCounts(lesson, r.style);
    const allPassed = counts.usable.length > 0 && counts.usable.every(function(i) { return counts.passed.has(counts.hashes[i]); });

    reviewProgress.textContent = r.round > 1 ? "Retry " + (r.round - 1) : "Results";

    let failList = "";
    if (failRows.length > 0) {
        failList = '<div class="review-fails">' + failRows.map(function(index) {
            const unit = lesson.units[index];
            const text = rowFlatText(unit, info.q) || rowFlatText(unit, info.a);
            return '<div><span class="review-row-number">' + (index + 1) + "</span>" + escapeHtml(shortText(text, 70)) + "</div>";
        }).join("") + "</div>";
    }

    reviewBody.innerHTML = '<div class="review-inner">' +
        '<div class="review-score">' + passes + " / " + answered + "</div>" +
        '<div class="review-score-sub">' + escapeHtml(sub) + "</div>" +
        (allPassed ? '<div class="review-notice">All rows in this lesson are passed!</div>' : "") +
        failList +
        (r.notice ? '<div class="review-notice">' + escapeHtml(r.notice) + "</div>" : "") +
        "</div>";

    const buttons = [];
    if (stoppedEarly) buttons.push('<button type="button" class="sheet-button" data-review="keep-going">Keep going</button>');
    if (failRows.length > 0) {
        buttons.push('<button type="button" class="sheet-button" data-review="retry">Retry the ' + failRows.length + (failRows.length === 1 ? " fail" : " fails") + "</button>");
    }
    // Every row failed in this review (not only those still failing after a Retry) that is not in the pile yet
    const toAdd = Array.from(r.r1Fail).filter(function(i) { return !r.pileAddedRows.has(i); });
    if (!isPile && toAdd.length > 0) {
        buttons.push('<button type="button" class="sheet-button" data-review="add-pile">' +
            (toAdd.length === 1 ? "Add the fail from this review to the pile" : "Add all " + toAdd.length + " fails from this review to the pile") + "</button>");
    }
    if (isPile && r.r1Pass.size > 0) {
        buttons.push('<button type="button" class="sheet-button" data-review="remove-passed">Remove the ' + r.r1Pass.size + " passed from the pile</button>");
    }
    if (allPassed && counts.passedTotal > 0) {
        buttons.push('<button type="button" class="sheet-button" data-review="clear-marks">Clear passed marks (start again)</button>');
    }
    // Take this review's fails out of the app: the phone's share menu (email, notes...) or the clipboard
    if (r.r1Fail.size > 0) {
        buttons.push('<div class="review-grade">' +
            (typeof navigator.share === "function" ? '<button type="button" class="sheet-button" data-review="share-fails">Share fails</button>' : "") +
            '<button type="button" class="sheet-button" data-review="copy-fails">Copy fails</button></div>');
    }
    const canAgain = reviewPoolRows(lesson, r.setup).length > 0;      // anything left for the same choices?
    buttons.push('<div class="review-grade">' +
        (canAgain ? '<button type="button" class="sheet-button" data-review="again">Review again</button>' : "") +
        '<button type="button" class="sheet-button" data-review="options">Review options</button></div>');
    buttons.push('<button type="button" class="sheet-button" data-review="done">Done</button>');
    reviewActions.innerHTML = '<div class="review-stack">' + buttons.join("") + "</div>" + reviewUndoHtml();
}

// The rows failed in this review, one per line, in spreadsheet order (A, B, then C if it has text),
// separated by tabs so they paste neatly into a spreadsheet and still read well in an email.
function reviewFailsText() {
    const lesson = reviewLesson();
    if (!lesson) return "";
    const flat = function(list) { return sentencesOf(list).join(" ").replace(/\s+/g, " ").trim(); };
    return Array.from(review.r1Fail).sort(function(a, b) { return a - b; }).map(function(index) {
        const unit = lesson.units[index];
        const cells = [flat(unit.l1), flat(unit.l2), flat(unit.l3)];
        if (!cells[2]) cells.pop();
        return cells.join("\t");
    }).join("\n");
}

async function reviewShareFails(copyOnly) {
    const lesson = reviewLesson();
    const text = reviewFailsText();
    if (!lesson || !text) return;
    if (!copyOnly) {
        try { await navigator.share({ title: lesson.title + " - fails", text: text }); } catch (e) { /* closed without sharing */ }
        return;
    }
    const ok = await copyToClipboard(text);
    const count = review.r1Fail.size;
    showToast(ok ? (count === 1 ? "1 fail copied" : count + " fails copied") : "Could not copy", ok ? "pass" : "fail");
}

function reviewRetry() {
    const r = review;
    const fails = reviewFailRows();
    if (fails.length === 0) return;
    r.round++;
    r.rows = fails;
    r.pos = 0;
    r.stage = "question";
    r.grades = []; r.newMark = []; r.unmarked = [];
    r.notice = "";
    renderReviewCard();
    reviewSpeakQuestion();
}

function reviewKeepGoing() {
    const r = review;
    r.stage = "question";
    r.notice = "";
    renderReviewCard();
    reviewSpeakQuestion();
}

// The × button: show the results so far, or leave if nothing has been answered
function reviewStop() {
    const r = review;
    if (!r) return;
    if (r.stage === "results" || r.grades.filter(Boolean).length === 0) { reviewExit(); return; }
    renderReviewResults();
}

// Leaving goes through the Back button's route, so one code path handles both
function reviewExit() { history.back(); }

// Called when the review screen is left (see the Back-button handler)
function endReviewSession() {
    clearAutoReveal();
    stopReviewSpeech();
    reviewKeepAwake(false);
    // the quiet sound that keeps the earbud buttons working is only wanted while reviewing
    earbudAudioWanted = false;
    if (earbudAudio && !earbudAudio.paused) earbudAudio.pause();
    if (hasMediaSession && earbudButtons) {
        try { navigator.mediaSession.playbackState = "paused"; } catch (e) {}
    }
    const finished = review;
    review = null;
    reviewScreen.hidden = true;
    return finished;
}

function returnToReaderAfterReview(finished) {
    showReaderScreen();
    if (finished.changedLesson) {
        openLesson(finished.lessonId, { replace: true });
    } else {
        if (readingArea.clientWidth !== lastPaginatedWidth || readingArea.clientHeight !== lastPaginatedHeight) {
            relayoutSoon();
        }
        displayPage();
    }
}

// Buttons on the review screen
reviewScreen.addEventListener("click", function(event) {
    const button = event.target.closest("[data-review]");
    if (!button || !review) return;
    const action = button.dataset.review;
    const lesson = reviewLesson();
    const info = reviewStyleInfo(review.style, reviewLesson());
    const unit = review.stage === "results" ? null : reviewCurrentUnit();

    if (action === "reveal") reviewReveal();
    else if (action === "pass") reviewGrade("pass");
    else if (action === "fail") reviewGrade("fail");
    else if (action === "undo") reviewUndo();
    else if (action === "hear-question" && unit) reviewHearQuestion();
    else if (action === "hear-l2" && unit) speakReviewSentences(rowSentences(unit, "l2"), "l2");
    else if (action === "retry") reviewRetry();
    else if (action === "keep-going") reviewKeepGoing();
    else if (action === "share-fails") reviewShareFails(false);
    else if (action === "copy-fails") reviewShareFails(true);
    else if (action === "add-pile") { reviewAddFailsToPile(Array.from(review.r1Fail), false); renderReviewResults(); }
    else if (action === "again") reviewAgain();
    else if (action === "options") openReviewPanel(review.lessonId, review.setup);
    else if (action === "remove-passed") { reviewRemovePassedFromPile(); renderReviewResults(); }
    else if (action === "clear-marks") {
        if (confirm('Clear the passed marks for "' + lesson.title + '"?\n\nThe lesson itself is not changed.')) {
            clearPassedMarks(lesson.id);
            review.notice = "Passed marks cleared.";
            renderReviewResults();
        }
    }
    else if (action === "done") reviewExit();
});

// Tap anywhere on a question to show the answer; a swipe to the left does the same
reviewBody.addEventListener("click", function(event) {
    if (event.target.closest("button")) return;
    if (review && review.stage === "question") reviewReveal();
});
// Swipes: on a question, right shows the answer. On an answer, right passes and left fails.
// A swipe has to be long and clearly sideways, and one right after the answer appeared is
// ignored, so a double swipe cannot grade a card by accident.
let reviewTouchX = null;
let reviewTouchY = null;
reviewScreen.addEventListener("touchstart", function(event) {
    if (event.touches.length !== 1 || event.target.closest(".top-bar")) { reviewTouchX = null; return; }
    reviewTouchX = event.touches[0].clientX;
    reviewTouchY = event.touches[0].clientY;
}, { passive: true });
reviewScreen.addEventListener("touchend", function(event) {
    if (reviewTouchX === null || !review) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - reviewTouchX;
    const dy = touch.clientY - reviewTouchY;
    reviewTouchX = null;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
    if (review.stage === "question") {
        if (dx > 0) reviewReveal();
    } else if (review.stage === "answer" && reviewSettings.swipe) {
        if (performance.now() - review.revealedAt < 450) return;
        reviewGrade(dx > 0 ? "pass" : "fail");
    }
}, { passive: true });

document.getElementById("review-stop").addEventListener("click", reviewStop);
document.getElementById("review-settings").addEventListener("click", toggleSettings);

// ── Ways to start a review, and clearing the marks ─────────────
document.getElementById("lesson-review-button").addEventListener("click", function() {
    const lessonId = menuLessonId;
    closeLessonMenu();
    if (lessonId) openReviewPanel(lessonId);
});

document.getElementById("lesson-clear-marks").addEventListener("click", function() {
    const lesson = library.find(function(l) { return l.id === menuLessonId; });
    if (!lesson) return;
    if (!confirm('Clear the passed marks for "' + lesson.title + '"?\n\nThe lesson itself is not changed.')) return;
    clearPassedMarks(lesson.id);
    document.getElementById("lesson-clear-marks").hidden = true;
    lessonExportStatus.textContent = "Passed marks cleared.";
});

document.getElementById("goto-review").addEventListener("click", function() {
    closeGotoPanel();
    if (!currentLessonId) return;
    saveCurrentPosition();                  // so "Start here" and "End here" use where you are now
    openReviewPanel(currentLessonId);
});

// When you press "Add lesson" the import screen starts on the right languages:
// the language you are viewing, otherwise the ones you used last time.
function applyImportLanguageDefaults() {
    // Importing from a category (or from "Other") starts with the type set to Other.
    const inCategory = isCategoryGroup(homeFilter);
    importTypeSelect.value = inCategory ? "other" : "language";
    refreshLanguageSelects();

    let categoryId = "";
    try { categoryId = localStorage.getItem("lastImportCategory") || ""; } catch (e) {}
    if (homeFilter.indexOf("cat:") === 0) categoryId = homeFilter.slice(4);
    else if (homeFilter === "other") categoryId = "";
    fillCategorySelect(importCategorySelect, categoryId);
    importCategorySetting.hidden = importTypeSelect.value !== "other";

    const hasOption = (select, value) => [...select.options].some(o => o.value === value);
    let l2 = "es-ES";
    let l1 = "en-GB";
    try {
        l2 = localStorage.getItem("lastImportL2") || l2;
        l1 = localStorage.getItem("lastImportL1") || l1;
    } catch (e) {}

    const category = categories.find(c => "cat:" + c.id === homeFilter);
    if (category) {
        l2 = category.l2Code;               // a category's own languages (English to start with)
        l1 = category.l1Code;
    } else if (homeFilter !== "all") {
        const mine = library
            .filter(l => lessonGroup(l) === homeFilter)
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        if (mine.length > 0) {
            l2 = mine[0].l2Code;
            l1 = mine[0].l1Code || l1;
        } else {
            const option = [...l2LanguageSelect.options].find(o => languagePrefix(o.value) === homeFilter);
            if (option) l2 = option.value;
        }
    }
    if (hasOption(l2LanguageSelect, l2)) l2LanguageSelect.value = l2;
    if (hasOption(l1LanguageSelect, l1)) l1LanguageSelect.value = l1;
    l2LanguageSelect.dataset.previous = l2LanguageSelect.value;
    l1LanguageSelect.dataset.previous = l1LanguageSelect.value;
}

// Choosing a category sets the languages to that category's own (English to start with).
function applyCategoryLanguages() {
    const category = categories.find(c => c.id === importCategorySelect.value);
    if (!category) return;
    setSelectValue(l2LanguageSelect, category.l2Code);
    setSelectValue(l1LanguageSelect, category.l1Code);
    l2LanguageSelect.dataset.previous = l2LanguageSelect.value;
    l1LanguageSelect.dataset.previous = l1LanguageSelect.value;
}

importTypeSelect.addEventListener("change", function() {
    const other = importTypeSelect.value === "other";
    importCategorySetting.hidden = !other;
    if (other) applyCategoryLanguages();
});

importCategorySelect.addEventListener("change", function() {
    if (importCategorySelect.value !== NEW_CATEGORY) {
        importCategorySelect.dataset.previous = importCategorySelect.value;
        applyCategoryLanguages();
        return;
    }
    const previous = importCategorySelect.dataset.previous || "";
    openGroupEdit({ key: null, onDone: function(created) {
        fillCategorySelect(importCategorySelect, created ? created.id : previous);
        if (created) applyCategoryLanguages();
    } });
});

function deleteLesson(lessonId) {
    const lesson = library.find(l => l.id === lessonId);
    if (!lesson) return;

    if (!confirm('Delete "' + lesson.title + '"?')) return;

    library = library.filter(l => l.id !== lessonId);
    saveLibrary();
    try { localStorage.removeItem(positionKey(lessonId)); } catch (e) {}
    clearPassedMarks(lessonId);
    clearBookmarks(lessonId);
    clearLessonPattern(lessonId);
    try { localStorage.removeItem(reviewSectionsKey(lessonId)); } catch (e) {}

    if (currentLessonId === lessonId) {
        currentLessonId = null;
        currentBook = null;
        showHomeScreen();
    } else {
        renderLibrary();
    }
}

// ═══════════════════════════════════════════════════════════════
//  OPENING A LESSON
// ═══════════════════════════════════════════════════════════════

// options.replace   : swap the current history entry (moving from one lesson to the next)
// options.fromStart : ignore the saved place and begin at the first sentence
// options.autoplay  : start reading aloud straight away
function openLesson(lessonId, options = {}) {
    const lesson = library.find(l => l.id === lessonId);
    if (!lesson) return;
    exitReadCopy(true);                 // a lesson always opens on the normal reading screen
    searchPanel.hidden = true;

    if (currentLessonId) {              // moving on from another lesson: silence it
        cancelSpeech();
        isSpeaking = false;
        ttsStopped = false;
        setTtsButtonState("play");
    }
    saveCurrentPosition();
    clearShuffleRepeat();               // a lesson always opens in its own order
    updateStateLabel();

    if (options.replace) history.replaceState({ view: 'reader' }, '', '#reader');
    else pushScreenState({ view: 'reader' }, '#reader');

    currentLessonId = lessonId;
    currentBook = {
        id: lesson.id,
        l2Code: lesson.l2Code,
        l2Name: lesson.l2Name,
        l1Code: lesson.l1Code,
        l1Name: lesson.l1Name
    };
    applyLanguageSettings(false);        // this language's speed / font / spacing (pagination follows below)
    updateSettingsAvailability();

    readingUnits = lesson.units.map((u, rowIndex) => {
        const l2 = Array.isArray(u.l2) ? u.l2 : [u.l2 || ""];
        const l1 = Array.isArray(u.l1) ? u.l1 : [u.l1 || ""];
        const l3Raw = Array.isArray(u.l3) ? u.l3 : (u.l3 ? [u.l3] : []);
        const l3 = l2.map((_, i) => String(l3Raw[i] ?? ""));   // one entry per sentence, "" where empty
        return { l2, l1, l3, origIndex: rowIndex };            // origIndex: the row's real place in the lesson
    });

    pages = [];
    lastPageKey = "";
    currentPage = 0;
    currentSentenceIndex = 0;
    displayMode = 2;

    // Make reader visible first — pagination needs real clientHeight
    showReaderScreen();

    populateTtsVoices();
    paginateReadingUnits();

    // Restore saved position
    const saved = loadSavedPosition(lesson);
    const place = locateGlobalSentence(options.fromStart ? 0 : saved.sentence);
    currentPage = place.page;
    currentSentenceIndex = place.sentence;

    let restoredMode = saved.mode;
    if (restoredMode === 0 && !thirdModeEnabled) restoredMode = 2;
    displayMode = restoredMode;

    displayPage();
    earbudStart();                       // earbud buttons (does nothing unless switched on)
    if (options.autoplay) startTts();
}

function goHome() {
    exitReadCopy(true);
    gotoPanel.hidden = true;
    bookmarksPanel.hidden = true;
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = false;
    setTtsButtonState("play");
    
    saveCurrentPosition();
    clearShuffleRepeat();
    currentLessonId = null;
    currentBook = null;
    earbudStop();
    showHomeScreen();
}

homeButton.addEventListener("click", function() {
    history.back(); // This triggers the popstate event, which calls goHome()
});

// ═══════════════════════════════════════════════════════════════
//  IMPORT FLOW
// ═══════════════════════════════════════════════════════════════

let pendingImportFiles = [];

function stripSpreadsheetExtension(name) {
    return name.replace(/\.(xlsx|xls|csv)$/i, "");
}

// Shows what has been chosen, and sets the title box and the button to match.
// One file: as always (you can type a title). Several: each lesson is named after its file.
function updateImportChoice() {
    const count = pendingImportFiles.length;
    if (count === 0) {
        fileNameDisplay.textContent = "No file selected";
        importTitleInput.disabled = false;
        importTitleInput.placeholder = "Defaults to filename";
        importConfirmButton.textContent = "Import lesson";
        importConfirmButton.disabled = true;
        return;
    }
    if (count === 1) {
        fileNameDisplay.textContent = pendingImportFiles[0].name;
        importTitleInput.disabled = false;
        importTitleInput.placeholder = "Defaults to filename";
        if (!importTitleInput.value) importTitleInput.value = stripSpreadsheetExtension(pendingImportFiles[0].name);
        importConfirmButton.textContent = "Import lesson";
    } else {
        fileNameDisplay.textContent = count + " files selected:\n" +
            pendingImportFiles.map(function(f) { return f.name; }).join("\n");
        importTitleInput.value = "";
        importTitleInput.disabled = true;
        importTitleInput.placeholder = "Each lesson is named after its file";
        importConfirmButton.textContent = "Import " + count + " lessons";
    }
    importConfirmButton.disabled = false;
}

addLessonButton.addEventListener("click", function() {
    closeAllModals();
    applyImportLanguageDefaults();
    importPanel.hidden = false;
    importTitleInput.value = "";
    importFileInput.value = "";
    pendingImportFiles = [];
    updateImportChoice();
});

importClose.addEventListener("click", function() {
    importPanel.hidden = true;
});

importFileInput.addEventListener("change", function() {
    // In file-name order (numbers counted properly: "Unit 2" before "Unit 10"), because
    // "Next lesson" follows the order lessons were imported in.
    pendingImportFiles = Array.from(importFileInput.files || []).sort(function(a, b) {
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
    updateImportChoice();
});

// Reads one spreadsheet and adds it to the library.
// Returns { status: "added" | "empty" | "unreadable" | "full", lesson, bookmarksLost }.
async function importOneFile(file, title, l2Code, l1Code, lessonType, createdAt, categoryId) {
    let parsed;
    try {
        parsed = extractHeadingRows(await parseExcelFile(file, l2Code, l1Code));
    } catch (error) {
        console.error(error);
        return { status: "unreadable" };
    }
    if (parsed.units.length === 0) return { status: "empty" };

    const lesson = {
        id: "les_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
        title: title,
        l2Code: l2Code,
        l2Name: languageNames[l2Code],
        l1Code: l1Code,
        l1Name: languageNames[l1Code],
        units: parsed.units,
        position: { page: 0, sentence: 0, mode: 1 },
        createdAt: createdAt
    };
    if (lessonType === "other") {                        // no type = a language lesson
        lesson.type = "other";
        if (categoryId) lesson.category = categoryId;    // no category = the "Other" group
    }

    library.push(lesson);
    if (!saveLibrary()) {
        library.pop();
        return { status: "full" };
    }
    const bookmarksLost = parsed.bookmarks.length > 0 && !saveBookmarks(lesson.id, parsed.bookmarks);
    return { status: "added", lesson: lesson, bookmarksLost: bookmarksLost };
}

// After something was added: remember the language choice, make the new lessons visible
// on the home screen, close the box.
function finishImport(addedLessons, l2Code, l1Code) {
    try {
        localStorage.setItem("lastImportL2", l2Code);
        localStorage.setItem("lastImportL1", l1Code);
        if (importTypeSelect.value === "other") localStorage.setItem("lastImportCategory", importCategorySelect.value === NEW_CATEGORY ? "" : importCategorySelect.value);
    } catch (e) {}
    const group = lessonGroup(addedLessons[addedLessons.length - 1]);
    hiddenLanguages.delete(group);
    if (homeFilter !== "all") homeFilter = group;
    saveHomeChoices();
    importPanel.hidden = true;
    renderLibrary();
}

importConfirmButton.addEventListener("click", async function() {
    if (pendingImportFiles.length === 0) return;

    if (typeof XLSX === "undefined") {
        alert("The spreadsheet reader could not be loaded. Its file " +
              "(xlsx.full.min.js) is missing from the app, and there is no " +
              "internet connection to fetch a copy. Please connect and " +
              "reload the app, then try again.");
        return;
    }

    const files = pendingImportFiles.slice();
    const l2Code = l2LanguageSelect.value;
    const l1Code = l1LanguageSelect.value;
    const lessonType = importTypeSelect.value;
    const categoryId = (lessonType === "other" && categories.some(c => c.id === importCategorySelect.value))
        ? importCategorySelect.value : "";
    const several = files.length > 1;
    const startTime = Date.now();

    importConfirmButton.disabled = true;                 // no second tap while it works
    if (several) importConfirmButton.textContent = "Importing\u2026";
    const results = [];
    try {
        for (let i = 0; i < files.length; i++) {
            const title = several ? stripSpreadsheetExtension(files[i].name)
                                  : (importTitleInput.value.trim() || stripSpreadsheetExtension(files[i].name));
            const result = await importOneFile(files[i], title, l2Code, l1Code, lessonType, startTime + i, categoryId);
            results.push({ name: files[i].name, result: result });
            if (result.status === "full") break;         // no point trying the rest
        }
    } finally {
        updateImportChoice();                            // button text and state back to normal
    }

    const added = results.filter(function(r) { return r.result.status === "added"; });
    const addedLessons = added.map(function(r) { return r.result.lesson; });

    // One file: exactly as before (silent on success, an alert on a problem).
    if (!several) {
        const result = results[0].result;
        if (result.status === "unreadable") {
            alert("There was a problem reading this file. Please check that " +
                  "it is an Excel or CSV file with the translation in column A " +
                  "and the original language in column B (column C is optional).");
        } else if (result.status === "empty") {
            alert("No reading text was found in this spreadsheet.");
        } else if (result.status === "full") {
            alert("This lesson could not be saved because the device " +
                  "storage is full. Delete a lesson you no longer need, " +
                  "then import again.");
        } else {
            if (result.bookmarksLost) {
                alert("The lesson was added, but its bookmarks could not be saved " +
                      "because the device storage is full.");
            }
            finishImport(addedLessons, l2Code, l1Code);
        }
        return;
    }

    // Several files: skip the ones that failed, and say what happened.
    const reasons = {
        unreadable: "could not be read",
        empty: "no reading text found",
        full: "the phone's storage is full"
    };
    const failed = results.filter(function(r) { return r.result.status !== "added"; });
    const notTried = files.length - results.length;
    const bookmarksLost = added.filter(function(r) { return r.result.bookmarksLost; }).length;

    const lines = [];
    lines.push(added.length === 1 ? "1 lesson added" : added.length + " lessons added");
    if (bookmarksLost > 0) {
        lines.push(bookmarksLost + (bookmarksLost === 1 ? " lesson was" : " lessons were") +
                   " added without its bookmarks (storage full)");
    }
    if (failed.length > 0) {
        lines.push("");
        lines.push("Not added:");
        failed.forEach(function(r) { lines.push(r.name + ": " + reasons[r.result.status]); });
    }
    if (notTried > 0) {
        lines.push("");
        lines.push(notTried + (notTried === 1 ? " more file was" : " more files were") +
                   " not tried because the phone's storage is full.");
    }
    const title = added.length === 0 ? "Nothing was imported"
                : (failed.length === 0 && notTried === 0) ? "Imported!"
                : "Imported, with problems";

    if (added.length > 0) finishImport(addedLessons, l2Code, l1Code);
    showMessage(title, lines.join("\n"));
});

async function parseExcelFile(file, l2Code, l1Code) {
    const data = await file.arrayBuffer();
    const workbook = XLSX.read(data);
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: "" });

    const l2Name = languageNames[l2Code];
    const l1Name = languageNames[l1Code];

    function normaliseHeading(value) {
        return String(value).trim().toLowerCase();
    }

    const l2Headings = ["l2", l2Name.toLowerCase(), l2Code.toLowerCase()];
    const l1Headings = ["l1", l1Name.toLowerCase(), l1Code.toLowerCase()];

    // Columns: A = translation (L1), B = original (L2), C = third mode (optional).
    let startRow = 0;
    if (rows.length > 0) {
        const firstColumn = normaliseHeading(rows[0][0]);
        const secondColumn = normaliseHeading(rows[0][1]);
        if (l1Headings.includes(firstColumn) && l2Headings.includes(secondColumn)) {
            startRow = 1;
        }
    }

    return rows.slice(startRow)
        .map(row => ({
            l1: [String(row[0] ?? "").trim()],
            l2: [String(row[1] ?? "").trim()],
            l3: [String(row[2] ?? "").trim()]
        }))
        .filter(unit => unit.l1[0] !== "" || unit.l2[0] !== "" || unit.l3[0] !== "");
}

// ═══════════════════════════════════════════════════════════════
//  PAGINATION
// ═══════════════════════════════════════════════════════════════

function paginateReadingUnits() {

    const availableHeight = readingArea.clientHeight - 40;
    const availableWidth = readingArea.clientWidth;

    // Remember exactly which sentence you are on, so we can find it again
    // after the pages are rebuilt.
    const anchorSentence = currentGlobalSentence();
    const wasOnEnd = !!pages[currentPage]?.isEnd;

    if (availableHeight <= 0 || !availableWidth) {
        // Can't measure right now: fall back to one unit per page.
        let counter = 0;
        pages = readingUnits.map(function(unit, index) {
            const l2 = Array.isArray(unit.l2) ? unit.l2 : [unit.l2 || ""];
            const l1 = Array.isArray(unit.l1) ? unit.l1 : [unit.l1 || ""];
            const l3 = Array.isArray(unit.l3) ? unit.l3 : [];
            const page = { l2: l2.slice(), l1: l1.slice(),
                           l3: l2.map((_, i) => l3[i] ?? ""),
                           startUnitIndex: index, endUnitIndex: index,
                           startSentence: counter };
            counter += l2.length;
            return page;
        });
        pages.push(makeEndPage(readingUnits.reduce((sum, unit) =>
            sum + (Array.isArray(unit.l2) ? unit.l2.length : 1), 0)));
        lastPaginatedWidth = 0;
        lastPaginatedHeight = 0;
        const fallbackPlace = locateGlobalSentence(anchorSentence);
        currentPage = wasOnEnd ? pages.length - 1 : fallbackPlace.page;
        currentSentenceIndex = wasOnEnd ? 0 : fallbackPlace.sentence;
        return;
    }
    const textStyle = getComputedStyle(readingArea);
    const currentFontSize = parseFloat(textStyle.fontSize);
    const paragraphMargin = currentFontSize * 0.8;

    const measureBox = document.createElement("div");
    measureBox.style.position = "absolute";
    measureBox.style.visibility = "hidden";
    measureBox.style.left = "-10000px";
    measureBox.style.top = "0";
    measureBox.style.width = availableWidth + "px";
    measureBox.style.fontFamily = textStyle.fontFamily;
    measureBox.style.fontSize = textStyle.fontSize;
    measureBox.style.lineHeight = textStyle.lineHeight;
    measureBox.style.fontWeight = textStyle.fontWeight;
    measureBox.style.letterSpacing = textStyle.letterSpacing;
    measureBox.style.overflowWrap = "break-word";
    document.body.appendChild(measureBox);

    // Column C only takes up room if it can actually be seen: not with the third view off,
    // and not when the Russian italic view shows the Russian text in its place.
    const columnCShown = thirdModeEnabled
        && !(russianItalicsEnabled && /^ru(-|$)/i.test(currentBook?.l2Code || ""));

    const measuredHeights = new Map();      // a repeated row is measured once, not once per pass
    function measureTexts(texts, lang) {
        let totalHeight = 0;
        texts.forEach(function(text) {
            const key = (lang || "") + "\u0001" + text;
            let height = measuredHeights.get(key);
            if (height === undefined) {
                const paragraph = document.createElement("p");
                paragraph.textContent = text;
                if (lang) paragraph.lang = lang;
                paragraph.style.margin = `0 0 ${paragraphMargin}px 0`;
                measureBox.appendChild(paragraph);
                height = paragraph.getBoundingClientRect().height + paragraphMargin;
                paragraph.remove();
                measuredHeights.set(key, height);
            }
            totalHeight += height;
        });
        return totalHeight;
    }

    const newPages = [];
    let currentPageData = null;
    let l2Height = 0;
    let l1Height = 0;
    let l3Height = 0;
    let sentenceCounter = 0;   // L2 sentences seen so far, across the whole lesson

    function finishPage(endIndex) {
        if (!currentPageData) return;
        currentPageData.endUnitIndex = endIndex;
        newPages.push(currentPageData);
    }

    readingUnits.forEach(function(unit, index) {
        const l2Texts = Array.isArray(unit.l2) ? unit.l2 : [unit.l2 || ""];
        const l1Texts = Array.isArray(unit.l1) ? unit.l1 : [unit.l1 || ""];

        // Third mode text: one entry per sentence ("" where empty). It only
        // takes up room on the page if this unit really has some.
        const l3Raw = Array.isArray(unit.l3) ? unit.l3 : [];
        const l3Texts = l2Texts.map((_, i) => String(l3Raw[i] ?? ""));
        const hasL3 = columnCShown && l3Texts.some(Boolean);

        const newL2Height = measureTexts(l2Texts, currentBook?.l2Code);
        const newL1Height = measureTexts(l1Texts, currentBook?.l1Code);
        const newL3Height = hasL3
            ? measureTexts(l3Texts.map(t => t || "\u00a0"))
            : 0;

        // Every mode shares the same page breaks, so the tallest of the three decides.
        const wouldOverflow =
            Math.max(l2Height + newL2Height, l1Height + newL1Height,
                     l3Height + newL3Height) > availableHeight;

        if ((wouldOverflow || unit.passStart) && currentPageData) {      // each pass of a repeat starts on a new page
            finishPage(index - 1);
            currentPageData = null;
            l2Height = 0;
            l1Height = 0;
            l3Height = 0;
        }

        if (!currentPageData) {
            currentPageData = {
                l2: [], l1: [], l3: [],
                startUnitIndex: index,
                startSentence: sentenceCounter
            };
        }

        currentPageData.l2.push(...l2Texts);
        currentPageData.l1.push(...l1Texts);
        currentPageData.l3.push(...l3Texts);
        l2Height += newL2Height;
        l1Height += newL1Height;
        l3Height += newL3Height;
        sentenceCounter += l2Texts.length;
    });

    finishPage(readingUnits.length - 1);
    measureBox.remove();

    newPages.push(makeEndPage(sentenceCounter));   // the end card is always the last page
    pages = newPages;
    lastPaginatedWidth = readingArea.clientWidth;
    lastPaginatedHeight = readingArea.clientHeight;

    // Put you back on the same sentence, wherever it landed in the new pages.
    if (wasOnEnd) {
        currentPage = pages.length - 1;          // stay on the end card
        currentSentenceIndex = 0;
    } else {
        const place = locateGlobalSentence(anchorSentence);
        currentPage = place.page;
        currentSentenceIndex = place.sentence;
    }
}

// ═══════════════════════════════════════════════════════════════
//  DISPLAY
// ═══════════════════════════════════════════════════════════════

function displayPage() {

    updateStateLabel();                               // "Shuffled · pass 2 of 3" follows the page
    if (!pages[currentPage]) {
        readingArea.innerHTML = "";
        pageNumber.textContent = "0 / 0";
        updateScrollButtons();
        return;
    }

    const page = pages[currentPage];
    const onEnd = !!page.isEnd;                       // the end card, not a page of text
    // Russian italics: a Russian lesson (L2 is Russian) with the option on.
    const russianItalics = russianItalicsEnabled && !onEnd && /^ru(-|$)/i.test(currentBook?.l2Code || "");
    const thirdHasText = !onEnd && (russianItalics ? page.l2 : (page.l3 || [])).some(Boolean);

    // Rebuilding the text (which happens whenever the highlight moves) would
    // normally snap a scrolled page back to the top. Note where we were, so
    // we can go back there if this is still the same page.
    const pageKey = pages[currentPage].startSentence + ":" +
                    lastPaginatedWidth + "x" + lastPaginatedHeight + ":" +
                    readingArea.style.fontSize + ":" + readingArea.style.lineHeight;
    const samePage = (pageKey === lastPageKey);
    const modeSwitched = samePage && displayMode !== lastRenderMode;
    const sameView = samePage && !modeSwitched;   // exactly what is already on screen
    const sentenceMoved = (currentSentenceIndex !== lastRenderSentence);
    const previousScrollTop = (pendingScrollTarget !== null)
        ? pendingScrollTarget
        : readingArea.scrollTop;

    if (!samePage) {
        heldReadingPoint = null;
        scrollByMode = {};
    }
    if (modeSwitched && readingArea.children.length > 0) {
        // Leaving a language: remember where we were in it, before it is redrawn.
        scrollByMode[lastRenderMode] = previousScrollTop;
        heldReadingPoint = captureReadingPoint(previousScrollTop);
    }

    readingArea.innerHTML = "";

    // Which text to show: L1, L2, or the third mode (only if it has any text on this page).
    const texts = onEnd ? []
        : displayMode === 1 ? page.l1
        : displayMode === 2 ? page.l2
        : (russianItalics ? page.l2 : (thirdHasText ? page.l3 : []));

    // Tell the browser which language this text is in, so it picks the right
    // letter shapes (this matters most for Japanese) and screen readers
    // pronounce it properly.
    const textLang = onEnd ? ""
                   : displayMode === 1 ? currentBook?.l1Code
                   : displayMode === 2 ? currentBook?.l2Code
                   : (russianItalics ? currentBook?.l2Code : "");
    if (textLang) readingArea.setAttribute("lang", textLang);
    else readingArea.removeAttribute("lang");
    readingArea.classList.toggle("russian-italic", displayMode === 0 && russianItalics);

    // Colour the particles only for Japanese text (not the third mode, which has no language).
    const colourJapanese = japaneseHighlightEnabled && !onEnd && /^ja(-|$)/i.test(textLang || "");

    // Colour the Russian letters only for Russian text. In the italic third view
    // a few letters change shape, so that view is told (italicView).
    const colourRussian = russianColourEnabled && !onEnd && /^ru(-|$)/i.test(textLang || "");
    const italicView = displayMode === 0 && russianItalics;
    // Italic focus replaces the usual Russian colours in the italic view, and (if its extra switch is on) in the
    // normal Russian views too, so the same letters can be found by flipping between the views.
    const colourRussianFocus = russianItalicFocus && !onEnd
        && (italicView || (russianItalicUpright && /^ru(-|$)/i.test(textLang || "")));

    // Colour the Spanish text only when it is Spanish (and not on the end card).
    const colourSpanish = spanishColour.enabled && !onEnd && /^es(-|$)/i.test(textLang || "");
    const colourItalian = italianColour.enabled && !onEnd && /^it(-|$)/i.test(textLang || "");
    const colourPortuguese = portugueseColour.enabled && !onEnd && /^pt(-|$)/i.test(textLang || "");
    const colourFrench = frenchColour.enabled && !onEnd && /^fr(-|$)/i.test(textLang || "");
    const colourGerman = germanColour.enabled && !onEnd && /^de(-|$)/i.test(textLang || "");
    const colourKorean = koreanColour.enabled && !onEnd && /^ko(-|$)/i.test(textLang || "");
    // English can be coloured as the language being learnt, as the translation, or both
    const colourEnglish = englishColourFor(displayMode === 1 ? "l1" : "l2") && !onEnd && /^en(-|$)/i.test(textLang || "");

    // Read and copy: the row that was tapped gets its own tint.
    const pickedRange = (readCopyOn && !onEnd && copyPickedUnit !== null)
        ? paragraphRangeOfUnit(pages[currentPage], copyPickedUnit) : null;

    readingArea.innerHTML = onEnd ? buildEndCardHtml() : texts.map((sentence, index) => {
        const classes = [];
        if (ttsHighlightEnabled && texts.length > 1 && index === currentSentenceIndex) {
            classes.push("tts-current-sentence");
        }
        if (searchPeek && page.startSentence + index === searchPeek.hit) classes.push("search-hit");
        if (pickedRange && index >= pickedRange[0] && index < pickedRange[1]) {
            classes.push("copy-picked");
        }
        const highlight = classes.length ? ' class="' + classes.join(" ") + '"' : '';
        // In the third mode, an empty cell still keeps its line so the rest stays lined up.
        const shown = breakLines(colourJapanese ? highlightJapanese(sentence)
                      : colourRussianFocus ? highlightRussianItalicFocus(sentence)
                      : colourRussian ? highlightRussian(sentence, italicView)
                      : colourSpanish ? highlightSpanish(sentence)
                      : colourItalian ? highlightItalian(sentence)
                      : colourPortuguese ? highlightPortuguese(sentence)
                      : colourFrench ? highlightFrench(sentence)
                      : colourGerman ? highlightGerman(sentence)
                      : colourKorean ? highlightKorean(sentence)
                      : colourEnglish ? highlightEnglish(sentence)
                      : escapeHtml(sentence), sentence, textLang)
            || (displayMode === 0 ? "&nbsp;" : "");
        return `<p${highlight}>${shown}</p>`;
    }).join("");

    if (sameView) {
        readingArea.scrollTop = previousScrollTop;
    } else if (modeSwitched) {
        if (followTogether) applyReadingPoint(heldReadingPoint);
        else readingArea.scrollTop = scrollByMode[displayMode] || 0;
    } else {
        readingArea.scrollTop = 0;              // a different page starts at the top
    }
    if (!sameView) {
        clearTimeout(pendingScrollTimer);
        pendingScrollTarget = null;
    }
    if (!onEnd && (!samePage || sentenceMoved)) {
        keepCurrentSentenceInView(samePage);    // glide if still on the same page
    }
    lastPageKey = pageKey;
    lastRenderMode = displayMode;
    lastRenderSentence = currentSentenceIndex;
    updateScrollButtons();
    refreshCopyBar(pickedRange);

    const l1Short = (currentBook?.l1Code || "").split("-")[0].toUpperCase();
    const l2Short = (currentBook?.l2Code || "").split("-")[0].toUpperCase();
    const modeLabels = ["3", l1Short, l2Short];   // 3 = the third view

    modeLabel.textContent = modeLabels[displayMode] || "";
    modeLabel.classList.toggle("blank", displayMode === 0 && !thirdHasText);   // dim when there is nothing to show
    modeLabel.setAttribute("aria-label",
        "View: " + (displayMode === 0 ? "third view" : modeLabels[displayMode]) +
        ". Activate to change.");

    pageNumber.textContent = onEnd ? "End" : counterText(page);

    saveCurrentPositionSoon();
}

// ── Scrolling a page that has more text than fits ──────────────────
// The reader never scrolls by dragging (dragging is for turning pages and
// changing language). Instead: arrow buttons, plus automatic scrolling
// while speech is playing.

const SCROLL_EDGE_GAP = 24;   // keep text clear of the arrow buttons

function scrollReadingTo(top, smooth) {
    clearTimeout(pendingScrollTimer);
    if (smooth) {
        pendingScrollTarget = top;
        pendingScrollTimer = setTimeout(function() { pendingScrollTarget = null; }, 700);
        readingArea.scrollTo({ top: top, behavior: "smooth" });
    } else {
        pendingScrollTarget = null;
        readingArea.scrollTop = top;
    }
}

// Show an arrow only when there is hidden text in that direction.
function updateScrollButtons() {
    const hiddenBelow = readingArea.scrollTop + readingArea.clientHeight <
                        readingArea.scrollHeight - 2;
    const hiddenAbove = readingArea.scrollTop > 2;
    scrollDownButton.hidden = !hiddenBelow;
    scrollUpButton.hidden = !hiddenAbove;

    if (pendingScrollTarget !== null &&
        Math.abs(readingArea.scrollTop - pendingScrollTarget) < 1) {
        pendingScrollTarget = null;   // the glide has arrived
    }
}

readingArea.addEventListener("scroll", updateScrollButtons);

function scrollReadingBy(direction) {
    const step = Math.max(40, readingArea.clientHeight * 0.8);   // leaves a little overlap
    const maxTop = Math.max(0, readingArea.scrollHeight - readingArea.clientHeight);
    const current = (pendingScrollTarget !== null) ? pendingScrollTarget : readingArea.scrollTop;
    scrollReadingTo(Math.max(0, Math.min(maxTop, current + direction * step)), true);
}

scrollDownButton.addEventListener("click", function() { scrollReadingBy(1); });
scrollUpButton.addEventListener("click", function() { scrollReadingBy(-1); });

// Scroll just enough that the current sentence is on screen. If the sentence
// is taller than the screen, show its beginning.
function keepCurrentSentenceInView(smooth) {
    if (readingArea.scrollHeight <= readingArea.clientHeight + 2) return;   // everything fits
    const paragraph = readingArea.children[currentSentenceIndex];
    if (!paragraph) return;

    const areaRect = readingArea.getBoundingClientRect();
    const paragraphRect = paragraph.getBoundingClientRect();
    const top = paragraphRect.top - areaRect.top + readingArea.scrollTop;
    const bottom = top + paragraphRect.height;
    const viewTop = readingArea.scrollTop;
    const viewHeight = readingArea.clientHeight;

    let target = viewTop;
    if (paragraphRect.height > viewHeight - 2 * SCROLL_EDGE_GAP) {
        target = top - SCROLL_EDGE_GAP;                          // too tall: show the start
    } else if (top - SCROLL_EDGE_GAP < viewTop) {
        target = top - SCROLL_EDGE_GAP;                          // sticks out above
    } else if (bottom + SCROLL_EDGE_GAP > viewTop + viewHeight) {
        target = bottom + SCROLL_EDGE_GAP - viewHeight;          // sticks out below
    }

    const maxTop = Math.max(0, readingArea.scrollHeight - viewHeight);
    target = Math.max(0, Math.min(maxTop, target));
    if (Math.abs(target - viewTop) < 1) return;
    scrollReadingTo(target, smooth);
}

// Inside one very tall sentence: when the voice reports which word it is on,
// scroll down in steps so the spoken part stays on screen. This only ever
// moves downward, and only for sentences taller than most of the screen.
function followSpokenPosition(charIndex, textLength) {
    if (textLength <= 0) return;
    if (readingArea.scrollHeight <= readingArea.clientHeight + 2) return;
    const paragraph = readingArea.children[currentSentenceIndex];
    if (!paragraph) return;

    const areaRect = readingArea.getBoundingClientRect();
    const paragraphRect = paragraph.getBoundingClientRect();
    const viewHeight = readingArea.clientHeight;
    if (paragraphRect.height < viewHeight * 0.6) return;

    const top = paragraphRect.top - areaRect.top + readingArea.scrollTop;
    const fraction = Math.max(0, Math.min(1, charIndex / textLength));
    const spokenY = top + fraction * paragraphRect.height;   // rough spot of the spoken word

    const viewTop = (pendingScrollTarget !== null) ? pendingScrollTarget : readingArea.scrollTop;
    if (spokenY <= viewTop + viewHeight * 0.65) return;       // still comfortably on screen

    const maxTop = Math.max(0, readingArea.scrollHeight - viewHeight);
    scrollReadingTo(Math.min(maxTop, spokenY - viewHeight * 0.25), true);
}

// ── Keeping your place when you switch language ────────────────────
// Before the text is redrawn in the other language we note which sentence
// (and how far through it) is at the top of the screen. After the redraw we
// scroll the new text to the matching spot.

function captureReadingPoint(effectiveScrollTop) {
    const maxTop = readingArea.scrollHeight - readingArea.clientHeight;
    if (maxTop <= 2) return null;                       // everything fitted, nothing to match
    const overall = Math.max(0, Math.min(1, effectiveScrollTop / maxTop));
    if (effectiveScrollTop <= 2) return { atStart: true, overall: 0 };
    if (effectiveScrollTop >= maxTop - 2) return { atEnd: true, overall: 1 };

    const kids = readingArea.children;
    const areaTop = readingArea.getBoundingClientRect().top;
    let index = 0;
    let fraction = 0;
    for (let i = 0; i < kids.length; i++) {
        const rect = kids[i].getBoundingClientRect();
        const top = rect.top - areaTop + readingArea.scrollTop;
        if (top > effectiveScrollTop + 1) break;
        index = i;
        fraction = rect.height > 0
            ? Math.max(0, Math.min(1, (effectiveScrollTop - top) / rect.height))
            : 0;
    }
    return { index: index, fraction: fraction, count: kids.length, overall: overall };
}

function applyReadingPoint(point) {
    const maxTop = Math.max(0, readingArea.scrollHeight - readingArea.clientHeight);
    if (!point || maxTop <= 0) {
        readingArea.scrollTop = 0;
        return;
    }

    let target;
    if (point.atStart) {
        target = 0;
    } else if (point.atEnd) {
        target = maxTop;
    } else {
        const kids = readingArea.children;
        if (kids.length === point.count && kids[point.index]) {
            const areaTop = readingArea.getBoundingClientRect().top;
            const rect = kids[point.index].getBoundingClientRect();
            const top = rect.top - areaTop + readingArea.scrollTop;
            target = top + point.fraction * rect.height;
        } else {
            target = point.overall * maxTop;            // sentence counts differ: use overall proportion
        }
    }
    readingArea.scrollTop = Math.max(0, Math.min(maxTop, target));
}

// ═══════════════════════════════════════════════════════════════
//  NAVIGATION HELPERS
// ═══════════════════════════════════════════════════════════════

// Modes: 1 = L1, 2 = L2, 0 = third mode (notes / romanised text).
// Order when swiping or tapping the mode label: L1 -> L2 -> third -> L1.
function cycleDisplayMode(direction) {
    if (pages[currentPage]?.isEnd) return;          // nothing to switch on the end card
    const order = thirdModeEnabled ? [1, 2, 0] : [1, 2];
    let position = order.indexOf(displayMode);
    if (position === -1) position = 0;
    position = (position + (direction === -1 ? order.length - 1 : 1)) % order.length;
    displayMode = order[position];
    ttsLog("mode -> " + displayMode);
    displayPage();
}

// ═══════════════════════════════════════════════════════════════
//  TTS ENGINE & STATE MACHINE
// ═══════════════════════════════════════════════════════════════

let isSpeaking = false;
let currentUtterance = null;
let currentSentenceIndex = 0;
let ttsStopped = false;
let ttsPage = -1;
let ttsSessionId = 0;

function setTtsButtonState(state) {
    if (readCopyOn) {                       // Read and copy: this button leads back to listening
        ttsIcon.setAttribute("href", "#i-headphones");
        ttsButton.setAttribute("title", "Back to listening");
        ttsButton.setAttribute("aria-label", "Back to listening");
        earbudShowState("play");
        return;
    }
    if (state === "stop") {
        ttsIcon.setAttribute("href", "#i-stop");
        ttsButton.setAttribute("title", "Stop");
        ttsButton.setAttribute("aria-label", "Stop");
    } else if (state === "continue") {
        ttsIcon.setAttribute("href", "#i-play");
        ttsButton.setAttribute("title", "Continue");
        ttsButton.setAttribute("aria-label", "Continue");
    } else {
        ttsIcon.setAttribute("href", "#i-play");
        ttsButton.setAttribute("title", "Play");
        ttsButton.setAttribute("aria-label", "Play");
    }
    earbudShowState(state);
}

// Event log. It always records into memory (no DOM writes, so it cannot
// change app behaviour). Show it with the "Show debug log" switch in
// Settings > Advanced, or by opening the app with ?debug in the URL.
const TTS_DEBUG = new URLSearchParams(location.search).has("debug");
const ttsLogLines = [];
let ttsLogVisible = TTS_DEBUG || localStorage.getItem("showDebugLog") === "true";

function renderTtsLog() {
    let box = document.getElementById("tts-debug");
    if (!ttsLogVisible) {
        if (box) box.remove();
        return;
    }
    if (!box) {
        box = document.createElement("pre");
        box.id = "tts-debug";
        box.style.cssText = "position:fixed;left:0;right:0;bottom:64px;margin:0;" +
            "padding:4px 8px;font:11px monospace;color:#0f0;background:rgba(0,0,0,.8);" +
            "z-index:999;pointer-events:none;white-space:pre-wrap;";
        document.body.appendChild(box);
    }
    box.textContent = "build " + APP_BUILD + "\n" + ttsLogLines.slice(-16).join("\n");
}

function ttsLog(message) {
    console.log("[tts]", message);
    ttsLogLines.push(message);
    if (ttsLogLines.length > 80) ttsLogLines.shift();
    if (ttsLogVisible) renderTtsLog();
}

const debugLogCheckbox = document.getElementById("show-debug-log");
debugLogCheckbox.checked = ttsLogVisible;
debugLogCheckbox.addEventListener("change", function() {
    ttsLogVisible = debugLogCheckbox.checked;
    localStorage.setItem("showDebugLog", ttsLogVisible);
    renderTtsLog();
});

// Record every raw pointer/click event and what it hit.
(function() {
    const describe = function(event) {
        const t = event.target;
        return (t.tagName || "?").toLowerCase() + (t.id ? "#" + t.id : "");
    };
    document.addEventListener("pointerdown", function(e) { ttsLog("pd " + describe(e)); }, true);
    document.addEventListener("pointerup", function(e) { ttsLog("pu " + describe(e)); }, true);
    document.addEventListener("pointercancel", function() { ttsLog("pointercancel"); }, true);
    document.addEventListener("click", function(e) { ttsLog("click " + describe(e)); }, true);
})();

// Invalidate the current session and silence the engine.
// cancel() is only called when the engine is actually busy: on Android
// Chrome an idle cancel() can swallow the next speak().
function cancelSpeech() {
    ttsSessionId++;
    currentUtterance = null;
    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending) {
        ttsLog("cancel()");
        synth.cancel();
    }
}

function stopTts(isPaused = true) {
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = isPaused;
    setTtsButtonState(isPaused ? "continue" : "play");
}

function startTts() {
    if (!speechSupported) return;
    if (readCopyOn) return;               // no speech on the Read and copy screen
    const synth = window.speechSynthesis;
    const wasBusy = synth.speaking || synth.pending;

    cancelSpeech();                       // bumps the session id
    const sessionId = ttsSessionId;

    isSpeaking = true;
    ttsStopped = false;
    setTtsButtonState("stop");
    ttsPage = currentPage;

    if (wasBusy) {
        // We just cancelled live audio: give the engine a moment to clear.
        setTimeout(function() {
            if (sessionId !== ttsSessionId || !isSpeaking || ttsStopped) return;
            speakNextSentence();
        }, 120);
    } else {
        // Engine idle: speak straight away, inside the tap gesture.
        speakNextSentence();
    }
}

// What gets spoken for one sentence, as a short list of steps.
// Normal is always just the L2 text. "L1 only" is just the L1 text. A sentence
// with no L1 text is read as L2 only, so there is never a pointless gap (and
// "L1 only" never goes silent).
// In the patterns with a gap, a short built-in pause ends every sentence, so
// the last point has a moment to sink in before the next one starts. The
// "Pause between sentences" slider is added on top of it, in every mode.
const PATTERN_PAUSE_SECONDS = 0.5;

function buildSpeechSteps(page, index) {
    const l2 = { kind: "l2", text: page.l2[index] };
    const l1Text = String((page.l1 || [])[index] ?? "").trim();
    const l1 = { kind: "l1", text: l1Text };

    // "L1 only" has no gap, so it behaves like Normal (no built-in pause).
    const hasGap = (readingPattern !== "normal" && readingPattern !== "l1-only");

    // Waiting time after the sentence. Normal with the slider at 0 has none.
    const pauseSeconds = (hasGap ? PATTERN_PAUSE_SECONDS : 0) + sentencePauseSeconds;
    function withPause(steps) {
        if (pauseSeconds > 0) steps.push({ kind: "gap", seconds: pauseSeconds });
        return steps;
    }

    if (readingPattern === "normal") return withPause([l2]);
    if (readingPattern === "l1-only") return withPause([l1Text ? l1 : l2]);

    // A sentence with no L1 text is read as L2 only, so there is no pointless gap.
    if (!l1Text) return withPause([l2]);

    const gap = { kind: "gap", seconds: gapSeconds };
    const steps = readingPattern === "l1-l2" ? [l1, gap, l2]
                : readingPattern === "l2-l1" ? [l2, gap, l1]
                : readingPattern === "l1-l2-l1" ? [l1, gap, l2, l1]
                : [l2, gap, l1, l2];
    return withPause(steps);
}

function speakNextSentence(attempt = 0, stepIndex = 0) {

    const sessionId = ttsSessionId;
    const sentences = pages[currentPage].l2;

    if (currentSentenceIndex >= sentences.length) {
        const nextPage = pages[currentPage + 1];
        if (nextPage && !nextPage.isEnd) {
            currentPage++;
            currentSentenceIndex = 0;
            ttsPage = currentPage;
            displayPage();
            speakNextSentence();
            return;
        }

        finishLessonSpeech();
        return;
    }

    // One sentence can be several steps (say L1, wait, say L2 ...).
    // This call does one step, then asks for the next.
    const steps = buildSpeechSteps(pages[currentPage], currentSentenceIndex);
    const step = steps[stepIndex];
    const isLastStep = stepIndex >= steps.length - 1;

    function afterStep() {
        if (isLastStep) {
            currentSentenceIndex++;
            speakNextSentence();
        } else {
            speakNextSentence(0, stepIndex + 1);
        }
    }

    // A gap is just waiting. Stop, a page turn or a new tap all end the
    // session, and the check below then lets the wait fizzle out.
    if (step.kind === "gap") {
        currentUtterance = null;
        ttsLog("gap " + step.seconds + "s");
        setTimeout(function() {
            if (sessionId !== ttsSessionId || ttsStopped || !isSpeaking) return;
            afterStep();
        }, step.seconds * 1000);
        return;
    }

    const utterance = new SpeechSynthesisUtterance(step.text);
    currentUtterance = utterance;
    let started = false;
    let wordEvents = 0;                       // how many "now on word N" reports the voice gave
    const sentenceLength = step.text.length;

    // L1 steps use the L1 language and the phone's automatic voice for it.
    // The voice you picked in Settings belongs to L2 only.
    utterance.lang = currentBook
        ? (step.kind === "l1" ? currentBook.l1Code : currentBook.l2Code)
        : "en-GB";

    if (step.kind === "l2" && selectedTtsVoiceURI) {
        const selectedVoice = availableTtsVoices.find(
            voice => voice.voiceURI === selectedTtsVoiceURI
        );
        if (selectedVoice) utterance.voice = selectedVoice;
    }

    utterance.rate = step.kind === "l1" ? ttsSpeedL1 : ttsSpeed;

    // True only while this exact utterance is the live one. Late events
    // from cancelled/retired utterances fail this check and are ignored.
    function isLive() {
        return !ttsStopped &&
               sessionId === ttsSessionId &&
               utterance === currentUtterance;
    }

    // Re-issue the same sentence (max 2 retries). Returns true if scheduled.
    function retry(reason) {
        if (attempt >= 2) return false;
        ttsLog("retry " + (attempt + 1) + " (" + reason + ")");
        currentUtterance = null;                 // retire this utterance
        const synth = window.speechSynthesis;
        if (synth.speaking || synth.pending) synth.cancel();
        setTimeout(function() {
            if (sessionId !== ttsSessionId || ttsStopped || !isSpeaking) return;
            speakNextSentence(attempt + 1, stepIndex);
        }, 200);
        return true;
    }

    utterance.onboundary = function(event) {
        if (!isLive()) return;
        if (step.kind !== "l2") return;       // following along only makes sense in L2
        if (event.name && event.name !== "word") return;
        wordEvents++;
        followSpokenPosition(event.charIndex || 0, sentenceLength);
    };

    utterance.onstart = function() {
        if (!isLive()) return;
        started = true;
        ttsLog("start " + step.kind);
    };

    utterance.onend = function() {
        if (!isLive()) return;
        ttsLog("end " + step.kind + ", word events: " + wordEvents);
        afterStep();
    };

    utterance.onerror = function(event) {
        if (!isLive()) return;
        ttsLog("error: " + event.error);

        // Android Chrome can fail the first utterance after a cancel()
        // with "interrupted"/"canceled". Try again before giving up.
        if ((event.error === "interrupted" || event.error === "canceled") &&
            retry(event.error)) return;

        isSpeaking = false;
        currentUtterance = null;
        setTtsButtonState("play");
    };

    // Call speak FIRST to preserve the user gesture window on Android
    ttsLog("speak " + step.kind + " (attempt " + attempt + ")");
    window.speechSynthesis.speak(utterance);

    // THEN update the UI (once per sentence, on its first step)
    if (stepIndex === 0) displayPage();

    // Watchdog: some engines drop the utterance without any event at all.
    setTimeout(function() {
        if (!isLive() || started) return;
        const synth = window.speechSynthesis;
        if (synth.speaking && !synth.pending) return;   // audio is playing anyway
        retry("no start");
    }, 700);
}

// ═══════════════════════════════════════════════════════════════
//  NAVIGATION HELPERS
// ═══════════════════════════════════════════════════════════════

function changePageWithTts(changeFn, sentenceIndex) {
    const wasPlaying = isSpeaking && !ttsStopped;
    
    cancelSpeech();
    changeFn();
    currentSentenceIndex = sentenceIndex || 0;
    ttsPage = currentPage;

    if (wasPlaying && continueTtsOnPageTurn && !pages[currentPage]?.isEnd) {
        startTts();
    } else {
        isSpeaking = false;
        ttsStopped = false;
        setTtsButtonState("play");
        displayPage();
    }
}

function goToPreviousPage() {
    if (currentPage > 0) changePageWithTts(function() { currentPage--; });
}

function goToNextPage() {
    if (currentPage < pages.length - 1) changePageWithTts(function() { currentPage++; });
}

function moveToSentence(direction) {
    if (pages[currentPage]?.isEnd) {                // on the end card: Up goes back to the text
        if (direction < 0 && realPageCount() > 0) {
            cancelSpeech();
            isSpeaking = false;
            ttsStopped = false;
            setTtsButtonState("play");
            currentPage = realPageCount() - 1;
            currentSentenceIndex = pages[currentPage].l2.length - 1;
            displayPage();
        }
        return;
    }

    const wasPlaying = isSpeaking && !ttsStopped;
    
    currentSentenceIndex += direction;

    if (currentSentenceIndex < 0) {
        if (currentPage > 0) {
            currentPage--;
            currentSentenceIndex = pages[currentPage].l2.length - 1;
        } else {
            currentSentenceIndex = 0;
            return;
        }
    }

    if (currentSentenceIndex >= pages[currentPage].l2.length) {
        if (currentPage < realPageCount() - 1) {
            currentPage++;
            currentSentenceIndex = 0;
        } else {
            currentSentenceIndex = pages[currentPage].l2.length - 1;
            return;
        }
    }

    if (wasPlaying) {
        startTts();
    } else {
        cancelSpeech();
        isSpeaking = false;
        ttsStopped = false;
        setTtsButtonState("play");
        displayPage();
    }
}

function jumpToSentence(index) {
    if (!pages[currentPage]) return;
    if (index < 0 || index >= pages[currentPage].l2.length) return;

    const wasPlaying = isSpeaking && !ttsStopped;
    const isCurrent = (index === currentSentenceIndex);
    ttsLog("jump i=" + index + " cur=" + currentSentenceIndex +
           " playing=" + wasPlaying + " tapStarts=" + tapStartsTts);

    if (!tapStartsTts) {
        if (wasPlaying && !isCurrent) {
            currentSentenceIndex = index;
            startTts();
        } else if (!isCurrent) {
            cancelSpeech();
            currentSentenceIndex = index;
            isSpeaking = false;
            ttsStopped = false;
            setTtsButtonState("play");
            displayPage();
        }
        return;
    }

    if (wasPlaying && isCurrent) {
        stopTts(true);
        return;
    }

    currentSentenceIndex = index;
    startTts();
}

// ═══════════════════════════════════════════════════════════════
//  END OF LESSON, AND GOING TO A PAGE
// ═══════════════════════════════════════════════════════════════

function goToStart() {
    changePageWithTts(function() { currentPage = 0; });
}

function goToEnd() {
    changePageWithTts(function() { currentPage = pages.length - 1; });   // the end card
}

// The bottom-left counter shows pages or the lesson's row numbers (chosen in the Go to page box).
let counterRows = localStorage.getItem("switchreader-counter") === "rows";

function lessonRowCount() {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    return lesson ? lesson.units.length : readingUnits.length;
}

// The row (counting from 1) that the current sentence belongs to
function currentRowNumber() {
    const page = pages[currentPage];
    if (!page || page.isEnd) return null;
    const unit = readingUnits[unitOfParagraph(page, currentSentenceIndex)] || readingUnits[page.startUnitIndex];
    return unit.origIndex + 1;
}

function counterText(page) {
    if (!counterRows) return `${currentPage + 1} / ${realPageCount()}`;
    // Shuffled rows are not next to each other, so only the current one is named
    if (shuffleOn) return `Row ${currentRowNumber()} / ${lessonRowCount()}`;
    const first = readingUnits[page.startUnitIndex].origIndex + 1;
    const last = readingUnits[page.endUnitIndex].origIndex + 1;
    return (first === last ? `Row ${first}` : `Rows ${first}\u2013${last}`) + ` / ${lessonRowCount()}`;
}

function goToPage(pageIndex) {
    const count = realPageCount();
    if (count === 0) return;
    const target = Math.max(0, Math.min(pageIndex, count - 1));
    changePageWithTts(function() { currentPage = target; });
}

// The next lesson is the one added just after this one. With "stays in the
// same language" on (the default) it skips lessons in other languages.
function findNextLesson() {
    const current = library.find(l => l.id === currentLessonId);
    if (!current) return null;

    const languageOf = code => (code || "").split("-")[0].toLowerCase();
    const inOrder = library
        .map((lesson, index) => ({ lesson: lesson, index: index }))
        .sort((a, b) => ((a.lesson.createdAt || 0) - (b.lesson.createdAt || 0)) || (a.index - b.index))
        .map(entry => entry.lesson);

    const start = inOrder.findIndex(l => l.id === current.id);
    for (let i = start + 1; i < inOrder.length; i++) {
        const candidate = inOrder[i];
        if (candidate.pile) continue;       // the review pile is never "the next lesson"
        // Language lessons and "Other" lessons never lead into each other.
        if ((candidate.type === "other") !== (current.type === "other")) continue;
        // "Other" lessons lead on within their own category.
        if (current.type === "other" && lessonGroup(candidate) !== lessonGroup(current)) continue;
        if (!nextSameLanguage || languageOf(candidate.l2Code) === languageOf(current.l2Code)) {
            return candidate;
        }
    }
    return null;
}

function buildEndCardHtml() {
    const lesson = library.find(l => l.id === currentLessonId);
    if (shuffleOn) {                     // a Shuffle / Repeat: do it again, change it, or Home (no next lesson)
        const run = shuffleRun;
        const fromSearch = !!run && run.setup.which === "search";
        const title = !run ? "End of the shuffle"
                    : fromSearch ? "End of the search results"
                    : run.passes > 1 || run.endless ? "End of the repeat"
                    : run.setup.order === "shuffled" ? "End of the shuffle" : "End of the range";
        const rows = run ? run.rows + (run.rows === 1 ? " row" : " rows") + (run.endless || run.passes > 1 ? " \u00b7 " + run.passes + " passes" : "") : "";
        return '<div class="end-card">' +
            '<div class="end-title">' + title + '</div>' +
            '<div class="end-lesson">' + escapeHtml(lesson ? lesson.title : "") + '</div>' +
            (rows ? '<div class="end-hint">' + rows + '</div>' : "") +
            '<button type="button" class="primary-button" data-end-action="again">Do it again</button>' +
            (fromSearch ? '<button type="button" class="primary-button" data-end-action="results">Back to results</button>'
                        : '<button type="button" class="primary-button" data-end-action="options">Change options</button>') +
            '<button type="button" class="primary-button" data-end-action="home">Home</button>' +
            '</div>';
    }
    const next = findNextLesson();

    let html = '<div class="end-card">' +
        '<div class="end-title">End of lesson</div>' +
        '<div class="end-lesson">' + escapeHtml(lesson ? lesson.title : "") + '</div>' +
        '<button type="button" class="primary-button" data-end-action="home">Home</button>' +
        '<button type="button" class="primary-button" data-end-action="restart">Back to start</button>';

    if (next) {
        html += '<button type="button" class="primary-button" data-end-action="next">' +
                'Next lesson: ' + escapeHtml(next.title) + '</button>';
    } else {
        const languageName = currentBook && currentBook.l2Name;
        html += '<div class="end-hint">No more ' +
                (nextSameLanguage && languageName ? escapeHtml(languageName) + ' ' : '') +
                'lessons.</div>';
    }
    return html + '</div>';
}

// Speech has read the last sentence: carry on into the next lesson, or show the end card.
function finishLessonSpeech() {
    currentUtterance = null;
    isSpeaking = false;
    ttsStopped = false;
    setTtsButtonState("play");

    const next = (autoNextLesson && !shuffleOn && !searchPeek) ? findNextLesson() : null;   // a shuffle stops at its end
    if (next) {
        ttsLog("end of lesson -> next lesson");
        currentPage = pages.length - 1;       // so this lesson is recorded as finished
        openLesson(next.id, { replace: true, fromStart: true, autoplay: true });
        return;
    }

    currentPage = pages.length - 1;                 // the end card
    currentSentenceIndex = 0;
    displayPage();
}

// Buttons on the end card
readingArea.addEventListener("click", function(event) {
    const button = event.target.closest("[data-end-action]");
    if (!button) return;
    if (button.dataset.endAction === "home") {
        homeButton.click();                 // the same as the Home button in the top corner
    } else if (button.dataset.endAction === "again") {
        if (shuffleRun) startShuffleRepeat(shuffleRun.setup);
    } else if (button.dataset.endAction === "results") {
        openSearch(true);
    } else if (button.dataset.endAction === "options") {
        openRepeatPanel(shuffleRun ? shuffleRun.setup : null);
    } else if (button.dataset.endAction === "restart") {
        goToStart();
    } else if (button.dataset.endAction === "next") {
        const next = findNextLesson();
        if (next) openLesson(next.id, { replace: true, fromStart: true });
    }
});

// The page number is a button: tap it to jump around.
const gotoInput = document.getElementById("goto-input");
const gotoTotal = document.getElementById("goto-total");

function openGotoPanel() {
    if (!currentLessonId || realPageCount() === 0) return;
    fillGotoNumber();
    gotoReadCopyButton.textContent = readCopyOn ? "Back to listening" : "Read and copy (no speech)";
    gotoShuffleButton.textContent = !shuffleOn ? "Shuffle / Repeat\u2026"
        : shuffleRun && shuffleRun.setup.which === "search" ? "Stop reading results" : "Stop shuffle / repeat";
    updateBookmarkButtons();
    gotoPanel.hidden = false;
}

function closeGotoPanel() {
    gotoPanel.hidden = true;
}

const gotoPrev = document.getElementById("goto-prev");
const gotoNext = document.getElementById("goto-next");

function gotoMaximum() { return counterRows ? lessonRowCount() : realPageCount(); }

function gotoCurrent() {
    if (pages[currentPage]?.isEnd) return gotoMaximum();
    return counterRows ? currentRowNumber() : currentPage + 1;
}

// Sets up the number box for whichever of Pages / Rows is chosen
function fillGotoNumber() {
    const word = counterRows ? "row" : "page";
    gotoTotal.textContent = "of " + gotoMaximum();
    gotoInput.max = gotoMaximum();
    gotoInput.value = pages[currentPage]?.isEnd ? "" : String(gotoCurrent());
    gotoInput.setAttribute("aria-label", counterRows ? "Row number" : "Page number");
    gotoPrev.setAttribute("aria-label", "Previous " + word + " number");
    gotoNext.setAttribute("aria-label", "Next " + word + " number");
    document.getElementById("goto-title").textContent = "Go to " + word;
    gotoPanel.querySelectorAll("[data-counter]").forEach(function(button) {
        const on = (button.dataset.counter === "rows") === counterRows;
        button.classList.toggle("on", on);
        button.setAttribute("aria-pressed", on);
    });
    updateGotoArrows();
}

gotoPanel.querySelectorAll("[data-counter]").forEach(function(button) {
    button.addEventListener("click", function() {
        counterRows = button.dataset.counter === "rows";
        try { localStorage.setItem("switchreader-counter", button.dataset.counter); } catch (e) {}
        fillGotoNumber();
        displayPage();                      // the counter behind the box changes at once
    });
});

// The number in the box, or (if it is empty) the page you are on now.
function gotoNumber() {
    const typed = parseInt(gotoInput.value, 10);
    if (Number.isFinite(typed)) return typed;
    return gotoCurrent();
}

function updateGotoArrows() {
    const count = gotoMaximum();
    const number = gotoNumber();
    gotoPrev.disabled = number <= 1;
    gotoNext.disabled = number >= count;
}

// Arrows change the number in the box (you still press Go, or type instead).
function gotoStep(delta) {
    const count = gotoMaximum();
    if (count === 0) return;
    gotoInput.value = String(Math.max(1, Math.min(count, gotoNumber() + delta)));
    updateGotoArrows();
}

// Tap = one step; hold = keeps stepping, so big jumps are quick.
function holdToStep(button, delta) {
    let startTimer = null;
    let repeatTimer = null;
    function stop() {
        clearTimeout(startTimer);
        clearInterval(repeatTimer);
        startTimer = repeatTimer = null;
    }
    button.addEventListener("pointerdown", function() {
        if (button.disabled) return;
        gotoStep(delta);
        startTimer = setTimeout(function() {
            repeatTimer = setInterval(function() { gotoStep(delta); }, 90);
        }, 450);
    });
    ["pointerup", "pointerleave", "pointercancel", "blur"].forEach(function(name) {
        button.addEventListener(name, stop);
    });
    button.addEventListener("click", function(event) {     // keyboard or screen reader activation
        if (event.detail === 0) gotoStep(delta);
    });
}

function submitGoto() {
    const number = parseInt(gotoInput.value, 10);
    if (!Number.isFinite(number)) return;
    closeGotoPanel();
    if (counterRows) jumpToRow(Math.max(1, Math.min(number, lessonRowCount())) - 1);
    else goToPage(number - 1);
}

pageNumber.addEventListener("click", openGotoPanel);
holdToStep(gotoPrev, -1);
holdToStep(gotoNext, 1);
gotoInput.addEventListener("input", updateGotoArrows);
document.getElementById("goto-close").addEventListener("click", closeGotoPanel);
gotoPanel.addEventListener("click", function(event) {
    if (event.target === gotoPanel) closeGotoPanel();        // tap outside the card
});
document.getElementById("goto-go").addEventListener("click", submitGoto);
gotoInput.addEventListener("keydown", function(event) {
    if (event.key === "Enter") { event.preventDefault(); submitGoto(); }
});
document.getElementById("goto-start").addEventListener("click", function() {
    closeGotoPanel();
    goToStart();
});
document.getElementById("goto-end").addEventListener("click", function() {
    closeGotoPanel();
    goToEnd();
});

// ═══════════════════════════════════════════════════════════════
//  BOOKMARKS
// ═══════════════════════════════════════════════════════════════
// A bookmark is a named row: a label and the row's real number in the lesson. Pick one from the
// list in the Go to page box and the reader jumps to that row. Bookmarks come from two places:
//   - you add one yourself ("Add bookmark" in the Go to page box), or
//   - the spreadsheet has a heading row: "*BM* Some label" in column A with B and C empty. At
//     import such a row is taken OUT of the lesson (so it is never read aloud, never turns up in
//     Review, and is not counted in the row numbers) and becomes a bookmark on the next real row.
// Bookmarks are kept apart from the lesson, like the passed marks, so saving one never rewrites
// the whole library. Review piles have none (their rows come and go, so row numbers shift).
// Shuffle is simply ignored: a bookmark always names the row's real place.

const BOOKMARK_MARKER = /^\s*\*BM\*\s*/i;

const bookmarksPanel = document.getElementById("bookmarks-panel");
const bookmarksList = document.getElementById("bookmarks-list");
const gotoAddBookmarkButton = document.getElementById("goto-addbookmark");
const gotoBookmarksButton = document.getElementById("goto-bookmarks");

function bookmarkKey(lessonId) { return "switchreader-bm-" + lessonId; }

// [{ row, label }] in row order. Anything unreadable is quietly ignored.
function loadBookmarks(lessonId) {
    try {
        const stored = JSON.parse(localStorage.getItem(bookmarkKey(lessonId)) || "null");
        if (!stored || !Array.isArray(stored.items)) return [];
        return stored.items
            .filter(function(b) { return b && typeof b.row === "number" && b.row >= 0 && typeof b.label === "string"; })
            .map(function(b) { return { row: Math.floor(b.row), label: b.label }; });
    } catch (e) {
        return [];
    }
}

// Returns false if the phone's storage is full.
function saveBookmarks(lessonId, items) {
    try {
        if (items.length === 0) {
            localStorage.removeItem(bookmarkKey(lessonId));
        } else {
            const ordered = items.slice().sort(function(a, b) { return a.row - b.row; });   // row order; ties keep their order
            localStorage.setItem(bookmarkKey(lessonId), JSON.stringify({ v: 1, items: ordered }));
        }
        return true;
    } catch (e) {
        return false;
    }
}

function clearBookmarks(lessonId) {
    try { localStorage.removeItem(bookmarkKey(lessonId)); } catch (e) {}
}

// The first words of a row, in the view you are on (used as a bookmark's label).
function bookmarkSnippet(unit) {
    if (!unit) return "";
    const join = function(v) {
        return (Array.isArray(v) ? v : [v]).map(function(s) { return String(s == null ? "" : s).trim(); })
            .filter(Boolean).join(" ");
    };
    const text = ((displayMode === 1 ? join(unit.l1) : join(unit.l2)) || join(unit.l1) || join(unit.l2))
        .replace(/\s+/g, " ");
    return text.length > 40 ? text.slice(0, 40).trim() + "\u2026" : text;
}

// Import: separate the "*BM* label" heading rows from the real rows.
// Returns { units, bookmarks } where each bookmark names the real row that follows its heading.
function extractHeadingRows(allUnits) {
    const units = [];
    const headings = [];
    allUnits.forEach(function(unit) {
        const a = unit.l1[0], b = unit.l2[0], c = unit.l3[0];
        if (BOOKMARK_MARKER.test(a) && b === "" && c === "") {
            headings.push({ row: units.length, label: a.replace(BOOKMARK_MARKER, "").trim() });
        } else {
            units.push(unit);
        }
    });
    const bookmarks = [];
    if (units.length > 0) {
        headings.forEach(function(h) {
            const row = Math.min(h.row, units.length - 1);            // a heading at the very end points at the last row
            bookmarks.push({ row: row, label: h.label || bookmarkSnippet(units[row]) });
        });
    }
    return { units: units, bookmarks: bookmarks };
}

// The row that holds the sentence you are on (what "Add bookmark" marks).
function currentRowUnit() {
    let left = currentGlobalSentence();
    for (let i = 0; i < readingUnits.length; i++) {
        const count = readingUnits[i].l2.length;
        if (left < count) return readingUnits[i];
        left -= count;
    }
    return readingUnits[readingUnits.length - 1] || null;
}

function currentLessonForBookmarks() {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    return (lesson && !lesson.pile) ? lesson : null;
}

// The two buttons in the Go to page box: hidden in review piles, and the list shows its count.
const gotoAddReviewButton = document.getElementById("goto-addreview");

function updateBookmarkButtons() {
    // "Add to review" (in a review pile it becomes "Remove from review")
    const openLesson = library.find(function(l) { return l.id === currentLessonId; });
    gotoAddReviewButton.hidden = !openLesson;
    if (openLesson) gotoAddReviewButton.textContent = openLesson.pile ? "Remove from review" : "Add to review";

    const lesson = currentLessonForBookmarks();
    gotoAddBookmarkButton.hidden = !lesson;
    gotoBookmarksButton.hidden = !lesson;
    if (!lesson) return;
    const count = loadBookmarks(lesson.id).length;
    gotoBookmarksButton.textContent = count > 0 ? "Bookmarks (" + count + ")" : "Bookmarks";
}

gotoAddBookmarkButton.addEventListener("click", function() {
    const lesson = currentLessonForBookmarks();
    const unit = currentRowUnit();
    closeGotoPanel();
    if (!lesson || !unit) return;
    const items = loadBookmarks(lesson.id);
    if (items.some(function(b) { return b.row === unit.origIndex; })) {
        showToast("Already bookmarked", "undo");
        return;
    }
    items.push({ row: unit.origIndex, label: bookmarkSnippet(unit) || ("Row " + (unit.origIndex + 1)) });
    if (!saveBookmarks(lesson.id, items)) {
        showToast("Not saved: the phone's storage is full", "undo");
        return;
    }
    showToast("Bookmarked: row " + (unit.origIndex + 1), "undo");
});

// Add the row you are on to the review pile (or, inside a pile, take it out again).
gotoAddReviewButton.addEventListener("click", function() {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    const unit = currentRowUnit();
    closeGotoPanel();
    if (!lesson || !unit) return;
    if (lesson.pile) {
        copyPickedUnit = readingUnits.indexOf(unit);
        removePickedRowFromPile();                          // the same code as Read and copy uses
        return;
    }
    const result = addUnitToReviewPile(lesson, unit);
    showToast(result.status === "saved" ? "Added to the review pile (" + result.count + ")"
            : result.status === "already" ? "Already in the review pile"
            : "Not saved: the phone's storage is full", "undo");
});

// Go to the first sentence of a row, wherever that row currently sits on the pages.
function jumpToRow(row) {
    let sentencesBefore = 0;
    let found = false;
    for (let i = 0; i < readingUnits.length; i++) {
        if (readingUnits[i].origIndex === row) { found = true; break; }
        sentencesBefore += readingUnits[i].l2.length;
    }
    if (!found) {
        if (shuffleOn) showToast("That row is not in this shuffle / repeat", "undo");
        return;
    }
    const place = locateGlobalSentence(sentencesBefore);
    copyPickedUnit = null;
    changePageWithTts(function() { currentPage = place.page; }, place.sentence);
}

function renderBookmarks() {
    const items = loadBookmarks(currentLessonId);
    bookmarksList.textContent = "";
    if (items.length === 0) {
        const empty = document.createElement("p");
        empty.className = "bookmarks-empty";
        empty.textContent = "No bookmarks yet. Tap the page number, then \u201cAdd bookmark\u201d.";
        bookmarksList.appendChild(empty);
        return;
    }
    items.forEach(function(bookmark, index) {
        const line = document.createElement("div");
        line.className = "bookmark-item";

        const main = document.createElement("button");
        main.type = "button";
        main.className = "bookmark-main";
        main.dataset.action = "jump";
        main.dataset.index = String(index);
        const rowNumber = document.createElement("span");
        rowNumber.className = "bookmark-row";
        rowNumber.textContent = "Row " + (bookmark.row + 1);
        const label = document.createElement("span");
        label.className = "bookmark-label";
        label.textContent = bookmark.label;
        main.appendChild(rowNumber);
        main.appendChild(label);

        const rename = document.createElement("button");
        rename.type = "button";
        rename.className = "bookmark-small";
        rename.dataset.action = "rename";
        rename.dataset.index = String(index);
        rename.textContent = "Rename";

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "icon-btn bookmark-delete";
        remove.dataset.action = "delete";
        remove.dataset.index = String(index);
        remove.setAttribute("aria-label", "Delete bookmark");
        remove.title = "Delete";
        remove.innerHTML = '<svg width="18" height="18"><use href="#i-trash"/></svg>';

        line.appendChild(main);
        line.appendChild(rename);
        line.appendChild(remove);
        bookmarksList.appendChild(line);
    });
}

gotoBookmarksButton.addEventListener("click", function() {
    if (!currentLessonForBookmarks()) return;
    renderBookmarks();
    closeGotoPanel();
    bookmarksPanel.hidden = false;
});

bookmarksList.addEventListener("click", function(event) {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const lesson = currentLessonForBookmarks();
    if (!lesson) return;
    const items = loadBookmarks(lesson.id);
    const index = parseInt(button.dataset.index, 10);
    const bookmark = items[index];
    if (!bookmark) return;

    if (button.dataset.action === "jump") {
        bookmarksPanel.hidden = true;
        jumpToRow(bookmark.row);
    } else if (button.dataset.action === "rename") {
        const answer = prompt("Rename this bookmark:", bookmark.label);
        if (answer === null) return;                       // cancelled
        const cleaned = answer.replace(/\s+/g, " ").trim();
        if (cleaned === "") return;                        // an empty name is ignored
        bookmark.label = cleaned;
        saveBookmarks(lesson.id, items);
        renderBookmarks();
    } else if (button.dataset.action === "delete") {
        if (!confirm('Delete the bookmark "' + bookmark.label + '"?')) return;
        items.splice(index, 1);
        saveBookmarks(lesson.id, items);
        renderBookmarks();
    }
});

document.getElementById("bookmarks-close").addEventListener("click", function() { bookmarksPanel.hidden = true; });
document.getElementById("bookmarks-back").addEventListener("click", function() {
    bookmarksPanel.hidden = true;
    openGotoPanel();                                       // back to the Go to page box
});
bookmarksPanel.addEventListener("click", function(event) {
    if (event.target === bookmarksPanel) bookmarksPanel.hidden = true;     // tap outside the card
});

// ═══════════════════════════════════════════════════════════════
//  READ AND COPY
// ═══════════════════════════════════════════════════════════════
// A quiet screen for reading and copying: no speech, text can be selected,
// and a tap on a sentence opens a small bar to copy it, share it, or save its
// row to the review pile. It is opened from the Go to page box, and the Play
// button turns into "Back to listening".

const gotoReadCopyButton = document.getElementById("goto-readcopy");

function enterReadCopy() {
    if (!currentLessonId || readCopyOn) return;
    cancelSpeech();                      // stop anything being spoken
    isSpeaking = false;
    ttsStopped = false;
    readCopyOn = true;
    copyPickedUnit = null;
    readerScreen.classList.add("read-copy");
    updateStateLabel();
    setTtsButtonState("play");
    displayPage();
}

function exitReadCopy(quiet) {
    if (!readCopyOn) return;
    readCopyOn = false;
    copyPickedUnit = null;
    const selection = window.getSelection && window.getSelection();
    if (selection) selection.removeAllRanges();
    readerScreen.classList.remove("read-copy");
    updateStateLabel();
    copyBar.hidden = true;
    setTtsButtonState("play");
    if (!quiet) displayPage();
}

gotoReadCopyButton.addEventListener("click", function() {
    closeGotoPanel();
    if (readCopyOn) exitReadCopy();
    else enterReadCopy();
});

// ═══════════════════════════════════════════════════════════════
//  SHUFFLE / REPEAT
// ═══════════════════════════════════════════════════════════════
// Go to page > Shuffle / Repeat... reads the whole lesson, a range of rows or some bookmark sections,
// in order or shuffled, once or several times (or until stopped). It lasts for this visit only: nothing
// is saved while it runs (so your real place and "Continue" stay as they were), and stopping it, going
// Home or opening the lesson again puts everything back. A row always stays together as one unit.
// How it works: while it runs, readingUnits is just a longer list: every pass is its own copy of the rows
// (in order, or freshly mixed), and the first row of each pass is marked passStart so it begins a new
// page. The pages, swipes, speech, reading patterns, gaps and speed then work on that list exactly as
// before. fullUnits keeps the lesson's own rows safe, and shuffleOn means "a Shuffle / Repeat is running".

const gotoShuffleButton = document.getElementById("goto-shuffle");
const REPEAT_TIMES = [1, 2, 3, 5, 10, 0];                  // 0 = until you stop it

function clearShuffleRepeat() {
    shuffleOn = false;
    shuffleRun = null;
    fullUnits = null;
    searchPeek = null;                  // and any look at a search result is over
    updateSearchBar();
}

function byOriginalRow(a, b) { return a.origIndex - b.origIndex; }

// The words in the top bar: "Shuffled", "Repeat · pass 2 of 3", "Read and copy", or both
function shuffleRepeatLabel() {
    if (!shuffleOn) return "";
    if (!shuffleRun) return "Shuffled";
    if (shuffleRun.setup.which === "search") {
        const q = shuffleRun.setup.query;
        return "Search: " + (q.length > 14 ? q.slice(0, 13) + "\u2026" : q) + " \u00b7 " + shuffleRun.rows + (shuffleRun.rows === 1 ? " row" : " rows");
    }
    const base = shuffleRun.setup.order === "shuffled" ? "Shuffled" : (shuffleRun.passes > 1 || shuffleRun.endless ? "Repeat" : "Range");
    if (shuffleRun.passes < 2 && !shuffleRun.endless) return base;
    const page = pages[currentPage];
    const unit = page ? readingUnits[page.isEnd ? readingUnits.length - 1 : page.startUnitIndex] : null;
    const pass = unit && unit.pass ? unit.pass : 1;
    return base + " \u00b7 pass " + pass + (shuffleRun.endless ? "" : " of " + shuffleRun.passes);
}
function updateStateLabel() {
    const parts = [];
    if (shuffleOn) parts.push(shuffleRepeatLabel());
    if (readCopyOn) parts.push("Read and copy");
    copyStateLabel.textContent = parts.join(" \u00b7 ");
    copyStateLabel.hidden = (parts.length === 0);
}

function shuffleList(list) {
    for (let i = list.length - 1; i > 0; i--) {                 // every order is equally likely
        const j = Math.floor(Math.random() * (i + 1));
        const swap = list[i]; list[i] = list[j]; list[j] = swap;
    }
    return list;
}

// The rows (0-based, in lesson order) the setup asks for, or null after a note about what to fix.
function shuffleRepeatRows(lesson, setup) {
    const total = lesson.units.length;
    if (setup.which === "search") return setup.rows.filter(function(r) { return r < total; });
    if (setup.which === "range") {
        if (!(setup.from >= 1 && setup.to <= total && setup.from <= setup.to)) {
            showToast("Check the From and To rows", "undo");
            return null;
        }
        const rows = [];
        for (let r = setup.from - 1; r <= setup.to - 1; r++) rows.push(r);
        return rows;
    }
    if (setup.which === "bookmarks") {
        const wanted = new Set(setup.sections || []);
        const chosen = bookmarkSections(lesson).filter(function(sec) { return wanted.has(sec.from); });
        if (chosen.length === 0) {
            showToast("Tick at least one section", "undo");
            return null;
        }
        const rows = new Set();
        chosen.forEach(function(sec) { for (let r = sec.from; r <= sec.to; r++) rows.add(r); });
        return Array.from(rows).sort(function(a, b) { return a - b; });
    }
    const all = [];
    for (let r = 0; r < total; r++) all.push(r);
    return all;
}

function startShuffleRepeat(setup) {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    if (!lesson || readingUnits.length === 0) return false;
    const rows = shuffleRepeatRows(lesson, setup);
    if (!rows) return false;
    const everything = rows.length === lesson.units.length;
    if (setup.order === "inorder" && setup.times === 1 && everything && setup.which !== "search") {
        showToast("That is just normal reading. Choose Shuffled, a range or a repeat", "undo");
        return false;
    }
    if (rows.length < 2 && setup.order === "shuffled" && setup.times === 1) {
        showToast("Only one row, so there is nothing to shuffle", "undo");
        return false;
    }
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = false;
    setTtsButtonState("play");
    if (!shuffleOn) {
        saveCurrentPosition();                                  // keep your real place safe before changing the rows
        fullUnits = readingUnits.slice().sort(byOriginalRow);
    }
    // "Until I stop" is a long run made ahead of time: about 2000 rows (at least 2 and at most 500 passes)
    const passes = setup.times > 0 ? setup.times : Math.max(2, Math.min(500, Math.ceil(2000 / rows.length)));
    const byRow = new Map();
    fullUnits.forEach(function(unit) { byRow.set(unit.origIndex, unit); });
    const built = [];
    for (let pass = 1; pass <= passes; pass++) {
        const order = rows.slice();
        if (setup.order === "shuffled") shuffleList(order);
        order.forEach(function(row, i) {
            built.push(Object.assign({}, byRow.get(row), { pass: pass, passStart: i === 0 }));
        });
    }
    readingUnits = built;
    shuffleRun = { setup: Object.assign({}, setup, { sections: (setup.sections || []).slice() }),
                   rows: rows.length, passes: passes, endless: setup.times === 0 };
    shuffleOn = true;
    copyPickedUnit = null;
    searchPeek = null;
    updateSearchBar();
    paginateReadingUnits();
    currentPage = 0;                            // always start at the beginning
    currentSentenceIndex = 0;
    lastPageKey = "";
    updateStateLabel();
    displayPage();
    return true;
}

function stopShuffleRepeat() {
    if (!shuffleOn) return;
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = false;
    setTtsButtonState("play");
    if (fullUnits) readingUnits = fullUnits.slice().sort(byOriginalRow);        // the lesson's own rows again
    clearShuffleRepeat();
    copyPickedUnit = null;
    paginateReadingUnits();
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    const saved = lesson ? loadSavedPosition(lesson) : { sentence: 0 };
    const place = locateGlobalSentence(saved.sentence);                          // back to your real place
    currentPage = place.page;
    currentSentenceIndex = place.sentence;
    lastPageKey = "";
    updateStateLabel();
    displayPage();
}

// ── The Shuffle / Repeat pop-up ────────────────────────────────
let repeatSetup = null;

function loadRepeatChoices() {
    const times = parseInt(localStorage.getItem("repeatTimes"), 10);
    return { order: localStorage.getItem("repeatOrder") === "inorder" ? "inorder" : "shuffled",
             times: REPEAT_TIMES.indexOf(times) !== -1 ? times : 1 };
}

function openRepeatPanel(previous) {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    if (!lesson) return;
    const total = lesson.units.length;
    const choices = loadRepeatChoices();
    repeatSetup = { lessonId: lesson.id, which: "all", from: 1, to: total, sections: [],
                    order: choices.order, times: choices.times };
    if (previous) {                                             // "Change options" starts from what was just run
        repeatSetup.which = previous.which;
        repeatSetup.from = previous.from;
        repeatSetup.to = previous.to;
        repeatSetup.sections = (previous.sections || []).slice();
        repeatSetup.order = previous.order;
        repeatSetup.times = previous.times;
    }
    renderRepeatPanel();
    repeatPanel.hidden = false;
    document.getElementById("repeat-body").scrollTop = 0;
}

function repeatRowText(lesson, n) {
    return '<div><span class="review-row-number">' + n + "</span>" + escapeHtml(shortText(rowFlatText(lesson.units[n - 1], "l2"), 60)) + "</div>";
}

function renderRepeatPanel() {
    const s = repeatSetup;
    const lesson = library.find(function(l) { return l.id === s.lessonId; });
    if (!s || !lesson) return;
    const total = lesson.units.length;
    const sections = bookmarkSections(lesson);
    const plural = function(n, word) { return n + " " + word + (n === 1 ? "" : "s"); };
    document.getElementById("repeat-lesson-name").textContent = lesson.title;

    document.querySelectorAll("#repeat-which .review-choice").forEach(function(button) {
        button.classList.toggle("on", button.dataset.which === s.which);
    });
    document.getElementById("repeat-choice-bookmarks").hidden = (sections.length === 0);
    document.getElementById("repeat-count-all").textContent = plural(total, "row");
    const rangeOk = s.from >= 1 && s.to <= total && s.from <= s.to;
    document.getElementById("repeat-count-range").textContent = rangeOk ? plural(s.to - s.from + 1, "row") : "";

    // bookmark sections
    const sectionBox = document.getElementById("repeat-sections");
    sectionBox.hidden = (s.which !== "bookmarks");
    if (s.which === "bookmarks") {
        const list = document.getElementById("repeat-sections-list");
        const scroll = list.scrollTop;
        const ticked = new Set(s.sections);
        list.textContent = "";
        sections.forEach(function(sec) {
            const count = sec.to - sec.from + 1;
            const line = document.createElement("label");
            line.className = "review-section";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.className = "review-tick";
            box.dataset.from = String(sec.from);
            box.checked = ticked.has(sec.from);
            const text = document.createElement("span");
            text.className = "review-section-text";
            const name = document.createElement("span");
            name.className = "review-section-label";
            name.textContent = sec.label;
            const meta = document.createElement("span");
            meta.className = "review-section-meta";
            meta.textContent = (count === 1 ? "row " + (sec.from + 1) : "rows " + (sec.from + 1) + "\u2013" + (sec.to + 1)) + " \u00b7 " + plural(count, "row");
            text.appendChild(name);
            text.appendChild(meta);
            line.appendChild(box);
            line.appendChild(text);
            list.appendChild(line);
        });
        list.scrollTop = scroll;
        document.getElementById("repeat-count-bookmarks").textContent = s.sections.length ? plural(s.sections.length, "section") : "";
    }

    // a range of rows
    const rangeBox = document.getElementById("repeat-range");
    rangeBox.hidden = (s.which !== "range");
    if (s.which === "range") {
        const fromInput = document.getElementById("repeat-from");
        const toInput = document.getElementById("repeat-to");
        if (document.activeElement !== fromInput) fromInput.value = isNaN(s.from) ? "" : String(s.from);
        if (document.activeElement !== toInput) toInput.value = isNaN(s.to) ? "" : String(s.to);
        document.getElementById("repeat-preview").innerHTML = rangeOk
            ? repeatRowText(lesson, s.from) + (s.to !== s.from ? repeatRowText(lesson, s.to) : "")
            : "Type row numbers from 1 to " + total + ".";
        const here = readingRowOf(lesson);
        const startHere = document.getElementById("repeat-start-here");
        const endHere = document.getElementById("repeat-end-here");
        startHere.hidden = endHere.hidden = (here === null);
        if (here !== null) {
            startHere.textContent = "Start here (row " + here + ")";
            endHere.textContent = "End here (row " + here + ")";
            startHere.dataset.row = endHere.dataset.row = String(here);
        }
    }

    document.querySelectorAll("#repeat-order .review-chip").forEach(function(button) {
        button.classList.toggle("on", button.dataset.order === s.order);
    });
    document.querySelectorAll("#repeat-times .review-chip").forEach(function(button) {
        button.classList.toggle("on", parseInt(button.dataset.times, 10) === s.times);
    });

    // a one-line summary of what Start will do
    let count = total;
    if (s.which === "range") count = rangeOk ? s.to - s.from + 1 : 0;
    if (s.which === "bookmarks") {
        const chosen = sections.filter(function(sec) { return s.sections.indexOf(sec.from) !== -1; });
        count = chosen.reduce(function(sum, sec) { return sum + (sec.to - sec.from + 1); }, 0);
    }
    let summary = plural(count, "row") + ", " + (s.order === "shuffled" ? "shuffled" : "in order");
    if (s.times === 0) summary += ", until you stop";
    else if (s.times > 1) summary += ", " + s.times + " times (" + plural(count * s.times, "row") + " to read)";
    document.getElementById("repeat-summary").textContent = count === 0 ? "No rows chosen yet." : summary;
}

function startFromRepeatPanel() {
    const s = repeatSetup;
    if (!s) return;
    const started = startShuffleRepeat({ which: s.which, from: s.from, to: s.to, sections: s.sections.slice(), order: s.order, times: s.times });
    if (!started) return;
    try {
        localStorage.setItem("repeatOrder", s.order);
        localStorage.setItem("repeatTimes", String(s.times));
    } catch (e) {}
    repeatPanel.hidden = true;
}

repeatPanel.addEventListener("click", function(event) {
    const s = repeatSetup;
    if (event.target === repeatPanel || event.target.closest("#repeat-close")) { repeatPanel.hidden = true; return; }
    if (!s) return;
    const lesson = library.find(function(l) { return l.id === s.lessonId; });
    if (!lesson) return;
    const total = lesson.units.length;
    const which = event.target.closest("#repeat-which .review-choice");
    if (which) { s.which = which.dataset.which; renderRepeatPanel(); return; }
    const order = event.target.closest("#repeat-order .review-chip");
    if (order) { s.order = order.dataset.order; renderRepeatPanel(); return; }
    const times = event.target.closest("#repeat-times .review-chip");
    if (times) { s.times = parseInt(times.dataset.times, 10); renderRepeatPanel(); return; }
    if (event.target.closest("#repeat-sections-all")) { s.sections = bookmarkSections(lesson).map(function(sec) { return sec.from; }); renderRepeatPanel(); return; }
    if (event.target.closest("#repeat-sections-none")) { s.sections = []; renderRepeatPanel(); return; }
    if (event.target.closest("#repeat-start-here")) {
        s.from = parseInt(document.getElementById("repeat-start-here").dataset.row, 10);
        if (!(s.to >= s.from)) s.to = total;
        renderRepeatPanel();
        return;
    }
    if (event.target.closest("#repeat-end-here")) {
        s.to = parseInt(document.getElementById("repeat-end-here").dataset.row, 10);
        if (!(s.from <= s.to)) s.from = 1;
        renderRepeatPanel();
        return;
    }
    if (event.target.closest("#repeat-start")) { startFromRepeatPanel(); return; }
});
document.getElementById("repeat-sections-list").addEventListener("change", function(event) {
    const s = repeatSetup;
    const box = event.target.closest(".review-tick");
    if (!s || !box) return;
    const from = parseInt(box.dataset.from, 10);
    s.sections = s.sections.filter(function(row) { return row !== from; });
    if (box.checked) s.sections.push(from);
    renderRepeatPanel();
});
document.getElementById("repeat-from").addEventListener("input", function(event) {
    if (!repeatSetup) return;
    repeatSetup.from = event.target.value === "" ? NaN : parseInt(event.target.value, 10);
    renderRepeatPanel();
});
document.getElementById("repeat-to").addEventListener("input", function(event) {
    if (!repeatSetup) return;
    repeatSetup.to = event.target.value === "" ? NaN : parseInt(event.target.value, 10);
    renderRepeatPanel();
});

gotoShuffleButton.addEventListener("click", function() {
    closeGotoPanel();
    if (shuffleOn) stopShuffleRepeat();
    else openRepeatPanel();
});

// How many lines one row takes up in the view on screen. (The third view has
// one line for each L2 sentence.)
function rowLineCount(unit) {
    return displayMode === 1 ? unit.l1.length : unit.l2.length;
}

// Which row a tapped line belongs to (-1 if none).
function unitOfParagraph(page, paragraphIndex) {
    let start = 0;
    for (let u = page.startUnitIndex; u <= page.endUnitIndex; u++) {
        const unit = readingUnits[u];
        if (!unit) break;
        const count = rowLineCount(unit);
        if (paragraphIndex < start + count) return u;
        start += count;
    }
    return -1;
}

// The lines [from, to) that a row fills on this page, or null if it is not on it.
function paragraphRangeOfUnit(page, unitIndex) {
    if (!page || page.isEnd) return null;
    if (unitIndex < page.startUnitIndex || unitIndex > page.endUnitIndex) return null;
    let start = 0;
    for (let u = page.startUnitIndex; u < unitIndex; u++) {
        start += rowLineCount(readingUnits[u]);
    }
    return [start, start + rowLineCount(readingUnits[unitIndex])];
}

function pickRowAtParagraph(index) {
    const page = pages[currentPage];
    if (!page || page.isEnd || index < 0) { closeCopyBar(); return; }
    const unitIndex = unitOfParagraph(page, index);
    if (unitIndex === -1) { closeCopyBar(); return; }

    if (copyPickedUnit === unitIndex && !copyBar.hidden) {   // tapping the same row again closes the bar
        closeCopyBar();
        return;
    }
    copyPickedUnit = unitIndex;
    copyPickedParagraph = index;
    if (index < page.l2.length) currentSentenceIndex = index;   // "Back to listening" starts from here
    displayPage();
}

function closeCopyBar() {
    copyPickedUnit = null;
    copyBar.hidden = true;
    if (readCopyOn) displayPage();
}

function copyRowLabel() {
    if (copyPickedUnit === null) return "";
    const unit = readingUnits[copyPickedUnit];
    const number = (unit && typeof unit.origIndex === "number") ? unit.origIndex + 1 : copyPickedUnit + 1;   // the real row, even when shuffled
    return "Row " + number + " of " + readingUnits.length;
}

// Called at the end of every redraw: shows or hides the bar to match.
function refreshCopyBar(pickedRange) {
    if (!readCopyOn || copyPickedUnit === null || !pickedRange) {
        if (!pickedRange) copyPickedUnit = null;      // the row is no longer on this page
        copyBar.hidden = true;
        return;
    }
    const lesson = library.find(l => l.id === currentLessonId);
    copyBar.hidden = false;
    copyBarStatus.textContent = copyRowLabel();
    copyShareButton.hidden = (typeof navigator.share !== "function");
    copyPileButton.hidden = !!(lesson && lesson.pile);   // no point saving a row into the pile it is already in
    copyRemoveButton.hidden = !(lesson && lesson.pile);  // ...but a pile's rows can be removed

    // Sit at the bottom, unless the tapped row is down there: then move to the top so it stays visible.
    copyBar.classList.remove("at-top");
    const pickedLines = readingArea.querySelectorAll("p.copy-picked");
    if (pickedLines.length > 0) {
        const rowBottom = pickedLines[pickedLines.length - 1].getBoundingClientRect().bottom;
        if (rowBottom > copyBar.getBoundingClientRect().top) copyBar.classList.add("at-top");
    }
}

let copyStatusTimer = null;
function setCopyStatus(message) {
    copyBarStatus.textContent = message;
    clearTimeout(copyStatusTimer);
    copyStatusTimer = setTimeout(function() {
        if (copyPickedUnit !== null) copyBarStatus.textContent = copyRowLabel();
    }, 2200);
}

function russianItalicsActive() {
    return russianItalicsEnabled && /^ru(-|$)/i.test(currentBook?.l2Code || "");
}

// The text of the tapped line, in the view on screen.
function sentenceCopyText() {
    const page = pages[currentPage];
    if (!page || copyPickedUnit === null) return "";
    const range = paragraphRangeOfUnit(page, copyPickedUnit);
    if (!range) return "";
    const texts = displayMode === 1 ? page.l1
                : displayMode === 2 ? page.l2
                : (russianItalicsActive() ? page.l2 : (page.l3 || []));
    const index = Math.min(Math.max(copyPickedParagraph, range[0]), range[1] - 1);
    return String(texts[index] || "").trim();
}

// The whole row in spreadsheet order: column A (L1), B (L2), then C (the third view) if it has text.
function rowCopyText() {
    const unit = readingUnits[copyPickedUnit];
    if (!unit) return "";
    const lines = [
        unit.l1.join(" ").trim(),
        unit.l2.join(" ").trim(),
        russianItalicsActive() ? "" : unit.l3.join(" ").trim()
    ];
    return lines.filter(Boolean).join("\n");
}

async function copyToClipboard(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (e) { /* fall through to the older way */ }
    try {
        const box = document.createElement("textarea");
        box.value = text;
        box.setAttribute("readonly", "");
        box.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
        document.body.appendChild(box);
        box.select();
        const ok = document.execCommand("copy");
        box.remove();
        return ok;
    } catch (e) {
        return false;
    }
}

// ── The review pile ───────────────────────────────────────────
// One ordinary lesson per language pair (and one for "Other" lessons), made by
// the app. Saved rows are added to it, and it can be read and heard like any lesson.

function pileIdFor(lesson) {
    let kind = "lang";
    if (lesson.type === "other") {
        const group = lessonGroup(lesson);
        kind = group.indexOf("cat:") === 0 ? "cat_" + group.slice(4) : "other";     // one pile per category
    }
    return "pile_" + kind + "_" + lesson.l2Code + "_" + lesson.l1Code;
}

function pileTitleFor(source) {
    const pair = source.l2Name + "\u2013" + source.l1Name;
    return source.type === "other"
        ? "Review pile: " + languageInfo(lessonGroup(source)).name + " (" + pair + ")"
        : "Review pile (" + pair + ")";
}

// Adds a copy of one row to the review pile for its lesson (made if it does not exist yet).
// Returns { status: "saved" | "already" | "full", count }.
function addUnitToReviewPile(source, unit) {
    const id = pileIdFor(source);
    let pile = library.find(l => l.id === id);
    let created = false;
    if (!pile) {
        pile = {
            id: id,
            title: pileTitleFor(source),
            l2Code: source.l2Code,
            l2Name: source.l2Name,
            l1Code: source.l1Code,
            l1Name: source.l1Name,
            units: [],
            position: { page: 0, sentence: 0, mode: 1 },
            createdAt: Date.now(),
            pile: true
        };
        if (source.type === "other") {
            pile.type = "other";
            if (source.category) pile.category = source.category;
        }
        library.push(pile);
        created = true;
    }

    const keyOf = u => (u.l1 || []).join("\u0001") + "\u0002" + (u.l2 || []).join("\u0001");
    if (pile.units.some(u => keyOf(u) === keyOf(unit))) return { status: "already", count: pile.units.length };

    pile.units.push({ l1: unit.l1.slice(), l2: unit.l2.slice(), l3: unit.l3.slice() });
    if (!saveLibrary()) {                 // storage full: undo
        pile.units.pop();
        if (created) library.pop();
        return { status: "full", count: 0 };
    }
    return { status: "saved", count: pile.units.length };
}

function saveRowToPile() {
    const source = library.find(l => l.id === currentLessonId);
    const unit = readingUnits[copyPickedUnit];
    if (!source || !unit) return;
    const result = addUnitToReviewPile(source, unit);
    setCopyStatus(result.status === "already" ? "Already in the review pile"
                : result.status === "full" ? "Not saved: the phone's storage is full"
                : "Saved to review pile (" + result.count + ")");
}

document.getElementById("copy-sentence").addEventListener("click", async function() {
    const text = sentenceCopyText();
    if (!text) { setCopyStatus("Nothing to copy here"); return; }
    setCopyStatus((await copyToClipboard(text)) ? "Sentence copied" : "Could not copy");
});

document.getElementById("copy-row").addEventListener("click", async function() {
    const text = rowCopyText();
    if (!text) { setCopyStatus("Nothing to copy here"); return; }
    setCopyStatus((await copyToClipboard(text)) ? "Row copied" : "Could not copy");
});

copyShareButton.addEventListener("click", async function() {
    const text = rowCopyText();
    if (!text) return;
    try { await navigator.share({ text: text }); } catch (e) { /* closed without sharing */ }
});

copyPileButton.addEventListener("click", saveRowToPile);

// Takes the tapped row out of the review pile that is open. (The pile only holds copies, so the
// row is still in its original lesson.) If it was the last row, the pile removes itself.
function removePickedRowFromPile() {
    const lesson = library.find(function(l) { return l.id === currentLessonId; });
    if (!lesson || !lesson.pile || copyPickedUnit === null) return;
    const readerRow = copyPickedUnit;                       // its place in what is on screen
    const pickedUnit = readingUnits[readerRow];
    if (!pickedUnit) return;
    const index = pickedUnit.origIndex;                     // its place in the lesson itself (differs when shuffled)
    const removed = lesson.units[index];
    if (!removed) return;

    const libraryBefore = library.slice();
    lesson.units.splice(index, 1);
    const wasLast = (lesson.units.length === 0);
    if (wasLast) library = library.filter(function(l) { return l.id !== lesson.id; });
    if (!saveLibrary()) {                                  // storage full: undo
        library = libraryBefore;
        lesson.units.splice(index, 0, removed);
        setCopyStatus("Not removed: the phone's storage is full");
        if (!readCopyOn) showToast("Not removed: the phone's storage is full", "undo");    // the copy bar is not showing
        return;
    }
    const passed = loadPassed(lesson.id);                  // its passed mark has no use any more
    passed.delete(rowHash(removed));
    savePassed(lesson.id, passed);
    copyPickedUnit = null;

    if (wasLast) {                                          // an empty pile is no use: tidy up and go Home
        try { localStorage.removeItem(positionKey(lesson.id)); } catch (e) {}
        clearPassedMarks(lesson.id);
        currentLessonId = null;
        showToast("Removed. The review pile is now empty, so it is gone.", "undo");
        history.back();                                     // the same route as the Home button
        return;
    }
    readingUnits = readingUnits.filter(function(u) { return u.origIndex !== index; });      // every copy of it (a repeat has several)
    readingUnits.forEach(function(u) { if (u.origIndex > index) u.origIndex--; });    // rows after it move up
    if (fullUnits) {
        fullUnits = fullUnits.filter(function(u) { return u.origIndex !== index; });
        fullUnits.forEach(function(u) { if (u.origIndex > index) u.origIndex--; });
    }
    if (shuffleRun) {
        shuffleRun.rows = Math.max(0, shuffleRun.rows - 1);
        readingUnits.forEach(function(u, i) { u.passStart = (i === 0 || u.pass !== readingUnits[i - 1].pass); });
    }
    paginateReadingUnits();                                 // finds your place again by itself
    displayPage();
    showToast("Removed from the pile", "undo");
}
copyRemoveButton.addEventListener("click", removePickedRowFromPile);
document.getElementById("copy-close").addEventListener("click", closeCopyBar);

// ═══════════════════════════════════════════════════════════════
//  TTS BUTTON LISTENER
// ═══════════════════════════════════════════════════════════════

ttsButton.addEventListener("click", function() {
    if (readCopyOn) { exitReadCopy(); return; }       // "Back to listening"
    if (!currentLessonId || pages.length === 0) return;
    if (!speechSupported) {
        alert("Text-to-speech is not supported by this browser.");
        return;
    }

    ttsLog("btn speaking=" + isSpeaking + " stopped=" + ttsStopped);

    if (isSpeaking && !ttsStopped) {
        stopTts(true);
        return;
    }

    if (pages[currentPage]?.isEnd) {        // play on the end card = read it again from the start
        currentPage = 0;
        currentSentenceIndex = 0;
    }
    startTts();
});

// ═══════════════════════════════════════════════════════════════
//  INPUT — SWIPE AND TAP
// ═══════════════════════════════════════════════════════════════

let swipeStartX = 0;
let swipeStartY = 0;
let swipeStartTime = 0;
let lastTouchTapAt = 0;
let isTrackingSwipe = false;
let touchDownAt = 0;                 // when the finger last went down
let touchUpAt = -1;                  // when it last came up (-1 = still down)
let lastPointerWasMouse = false;

readingAreaSection.addEventListener("pointerdown", function(event) {
    lastPointerWasMouse = (event.pointerType === "mouse");
    if (event.pointerType !== "touch") return;
    if (event.target.closest("button")) return;

    touchDownAt = performance.now();
    touchUpAt = -1;

    swipeStartX = event.clientX;
    swipeStartY = event.clientY;
    swipeStartTime = performance.now();
    isTrackingSwipe = true;
});

readingAreaSection.addEventListener("pointerup", function(event) {
    if (!isTrackingSwipe) return;
    isTrackingSwipe = false;
    touchUpAt = performance.now();

    const differenceX = event.clientX - swipeStartX;
    const differenceY = event.clientY - swipeStartY;
    const minimumSwipe = 50;

    const moved = Math.max(Math.abs(differenceX), Math.abs(differenceY));

    // A short, nearly stationary touch is a tap. Handle it here instead of
    // waiting for the browser's synthesised click, which Chrome on Android
    // sometimes never delivers.
    if (moved < 10 && performance.now() - swipeStartTime < 600) {
        lastTouchTapAt = performance.now();
        handleReadingTap(event.clientY);
        return;
    }

    if (moved < minimumSwipe) return;

    if (Math.abs(differenceX) > Math.abs(differenceY)) {
        if (differenceX < 0) goToNextPage();
        else goToPreviousPage();
    } else {
        if (differenceY < 0) cycleDisplayMode(1);
        else cycleDisplayMode(-1);
    }
});

readingAreaSection.addEventListener("pointercancel", function() {
    isTrackingSwipe = false;
    touchUpAt = performance.now();
});

// Don't let Chrome select words in the reader. This also stops the
// "Tap to search" prompt, which is triggered by that selection.
// The one exception is the Read and copy screen, and there only for a deliberate
// long-press (or the mouse). A quick tap is still blocked, so the pop-up stays away.
function selectionAllowedNow() {
    if (!readCopyOn) return false;
    if (lastPointerWasMouse) return true;
    const now = performance.now();
    const end = (touchUpAt >= touchDownAt) ? touchUpAt : now;   // finger still down?
    return (end - touchDownAt) >= 350 && (now - end) < 400;
}

document.addEventListener("selectstart", function(event) {
    const node = event.target.nodeType === 1 ? event.target : event.target.parentElement;
    if (node && node.closest(".reading-area") && !selectionAllowedNow()) event.preventDefault();
});

readingAreaSection.addEventListener("contextmenu", function(event) {
    if (readCopyOn) return;   // Read and copy: let the phone's own copy menu appear
    event.preventDefault();   // long-press menu
});

// Tapping anywhere in the reading area counts. A tap on (or just beside) a
// sentence picks that sentence; a tap in empty space, or anywhere in blank
// mode where there is no text, acts on the current sentence.
function handleReadingTap(clientY) {
    const paragraphs = Array.from(readingArea.querySelectorAll("p"));
    const margin = 12;   // px of forgiveness around each paragraph

    let index = paragraphs.findIndex(function(p) {
        const rect = p.getBoundingClientRect();
        return clientY >= rect.top - margin && clientY <= rect.bottom + margin;
    });

    if (readCopyOn) {                       // Read and copy: a tap picks a row, it never speaks
        pickRowAtParagraph(index);
        return;
    }

    if (index === -1) {
        index = currentSentenceIndex;
        ttsLog("tap in empty space -> current sentence");
    }

    jumpToSentence(index);
}

// Fallback for mouse input and touches that weren't handled on pointerup.
readingAreaSection.addEventListener("click", function(event) {
    if (event.target.closest("button")) return;
    if (performance.now() - lastTouchTapAt < 800) return;   // already handled
    handleReadingTap(event.clientY);
});

modeLabel.addEventListener("click", function() {
    cycleDisplayMode(1);
});

// ═══════════════════════════════════════════════════════════════
//  KEYBOARD
// ═══════════════════════════════════════════════════════════════

document.addEventListener("keydown", function(event) {

    if (event.key === "Escape") {
        if (!messagePanel.hidden) { messagePanel.hidden = true; return; }
        if (!repeatPanel.hidden) { repeatPanel.hidden = true; return; }
        if (!linebreakPanel.hidden) { linebreakPanel.hidden = true; return; }
        if (!colourPanel.hidden) { colourPanel.hidden = true; return; }
        if (!languagePickerPanel.hidden) { languagePickerPanel.hidden = true; return; }
        if (!groupEditPanel.hidden) { groupEditPanel.hidden = true; return; }
        if (!lessonChangePanel.hidden) { lessonChangePanel.hidden = true; return; }
        if (!bookmarksPanel.hidden) { bookmarksPanel.hidden = true; return; }
        if (!reviewPanel.hidden) { reviewPanel.hidden = true; return; }
        if (!searchPanel.hidden) { closeSearch(); return; }
        if (!settingsPanel.hidden) { settingsPanel.hidden = true; return; }
        if (!importPanel.hidden) { importPanel.hidden = true; return; }
        if (!gotoPanel.hidden) { gotoPanel.hidden = true; return; }
        if (!languagesPanel.hidden) { languagesPanel.hidden = true; return; }
        if (!lessonMenuPanel.hidden) { closeLessonMenu(); return; }
    }

    if (readerScreen.hidden) return;
    if (!settingsPanel.hidden) return;
    if (!importPanel.hidden) return;
    if (!gotoPanel.hidden) return;
    if (!bookmarksPanel.hidden) return;
    if (!languagePickerPanel.hidden || !groupEditPanel.hidden || !lessonChangePanel.hidden) return;
    if (!languagesPanel.hidden) return;
    if (!lessonMenuPanel.hidden) return;
    if (!reviewPanel.hidden) return;
    if (!messagePanel.hidden) return;
    if (!colourPanel.hidden) return;
    if (!linebreakPanel.hidden) return;
    if (!repeatPanel.hidden) return;
    if (!searchPanel.hidden) return;

    if (event.target.matches("input, textarea, select") ||
        event.target.isContentEditable) return;

    if (event.repeat) return;

    if (event.code === "Space") {
        event.preventDefault();
        ttsButton.click();
    }

    if (event.key.toLowerCase() === "c") {
        event.preventDefault();
        cycleDisplayMode(1);
    }

    if (event.key === "ArrowLeft") { goToPreviousPage(); }
    if (event.key === "ArrowRight") { goToNextPage(); }
    if (event.key === "ArrowUp" && !readCopyOn) { moveToSentence(-1); }
    if (event.key === "ArrowDown" && !readCopyOn) { moveToSentence(1); }
});

// ═══════════════════════════════════════════════════════════════
//  SEARCH (the open lesson only)
// ═══════════════════════════════════════════════════════════════
// Finds a string of letters in the lesson's rows. Jumping to a result is only a
// "look": your saved place does not move until you tap "Continue here".

const SEARCH_PREFS_KEY = "switchreader-search-prefs";
const SEARCH_HISTORY_KEY = "switchreader-search-history";
const SEARCH_COLUMNS = ["l2", "l1", "l3"];
const SEARCH_PAGE_SIZE = 100;            // results drawn at a time

const searchInput = document.getElementById("search-input");
const searchResults = document.getElementById("search-results");
let search = null;       // { lessonId, query, found: [], open: Set of rows showing everything, shown }

// ── Matching: ignores capitals and accents, but keeps ñ, й and the Japanese marks ──
// Returns the simplified text, and where each of its characters came from.
function searchFold(text) {
    let out = "";
    const starts = [], ends = [];
    const clusters = /\P{M}\p{M}*|\p{M}+/gu;          // a letter together with any marks on it
    let match;
    while ((match = clusters.exec(String(text))) !== null) {
        let c = match[0].normalize("NFC");
        if (/^\p{Script=Latin}/u.test(c)) {
            const parts = c.normalize("NFD");
            c = /^n\u0303/i.test(parts) ? "ñ" : parts.replace(/\p{M}/gu, "");
        } else if (/^\p{Script=Cyrillic}/u.test(c)) {
            c = c.replace(/[\u0300\u0301]/g, "").replace(/ё/g, "е").replace(/Ё/g, "Е");   // stress marks, ё
        }
        c = c.toLowerCase().replace(/[\u2018\u2019]/g, "'");
        if (/^\s+$/.test(c)) {
            if (out.endsWith(" ")) { ends[ends.length - 1] = clusters.lastIndex; continue; }
            c = " ";
        }
        for (let i = 0; i < c.length; i++) { starts.push(match.index); ends.push(clusters.lastIndex); }
        out += c;
    }
    return { text: out, starts: starts, ends: ends };
}

// The text as safe HTML, with every match marked.
function searchMarkHtml(text, needle) {
    const folded = searchFold(text);
    let html = "", done = 0, at = needle ? folded.text.indexOf(needle) : -1;
    while (at !== -1) {
        const from = Math.max(done, folded.starts[at]);
        const to = folded.ends[at + needle.length - 1];
        if (to > from) {
            html += escapeHtml(text.slice(done, from)) + "<mark>" + escapeHtml(text.slice(from, to)) + "</mark>";
            done = to;
        }
        at = folded.text.indexOf(needle, at + needle.length);
    }
    return html + escapeHtml(text.slice(done));
}

function searchLesson() {
    return library.find(function(l) { return l.id === currentLessonId; });
}

function searchCell(unit, column) {
    const value = unit[column];
    return (Array.isArray(value) ? value : [value || ""]).map(function(t) { return String(t ?? ""); });
}

// Column C is offered only when it can be seen in this lesson.
function searchAvailableColumns(lesson) {
    const italic = russianItalicsEnabled && /^ru(-|$)/i.test(lesson.l2Code || "");
    const hasC = thirdModeEnabled && !italic &&
        lesson.units.some(function(u) { return searchCell(u, "l3").some(Boolean); });
    return hasC ? SEARCH_COLUMNS.slice() : ["l2", "l1"];
}

function loadSearchPrefs() {
    const prefs = { in: { l2: true, l1: true, l3: true }, show: { l2: true, l1: true, l3: true } };
    try {
        const saved = JSON.parse(localStorage.getItem(SEARCH_PREFS_KEY) || "{}");
        ["in", "show"].forEach(function(row) {
            SEARCH_COLUMNS.forEach(function(c) {
                if (saved[row] && typeof saved[row][c] === "boolean") prefs[row][c] = saved[row][c];
            });
        });
    } catch (e) {}
    return prefs;
}

// What is actually switched on for this lesson (never nothing in a row).
function searchChosen(row, available) {
    const prefs = loadSearchPrefs();
    const chosen = available.filter(function(c) { return prefs[row][c]; });
    return chosen.length ? chosen : ["l2", "l1"];
}

function toggleSearchChip(row, column) {
    const available = searchAvailableColumns(searchLesson());
    const chosen = searchChosen(row, available);
    const on = chosen.indexOf(column) === -1;
    if (!on && chosen.length === 1) return;                 // at least one stays on
    const prefs = loadSearchPrefs();
    available.forEach(function(c) { prefs[row][c] = chosen.indexOf(c) !== -1; });
    prefs[row][column] = on;
    try { localStorage.setItem(SEARCH_PREFS_KEY, JSON.stringify(prefs)); } catch (e) {}
}

function loadSearchHistory() {
    try {
        const list = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || "[]");
        return Array.isArray(list) ? list.filter(function(q) { return typeof q === "string"; }) : [];
    } catch (e) { return []; }
}

function rememberSearch() {
    const query = search ? search.query.trim() : "";
    if (!query) return;
    const list = loadSearchHistory().filter(function(q) { return searchFold(q).text !== searchFold(query).text; });
    list.unshift(query);
    try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, 10))); } catch (e) {}
}

// One entry per matching row: the first sentence that matches, and in which columns.
function findSearchResults(lesson, query) {
    const needle = searchFold(query.trim()).text;
    if (!needle) return [];
    const columns = searchChosen("in", searchAvailableColumns(lesson));
    const results = [];
    lesson.units.forEach(function(unit, row) {
        let sentence = -1;
        const matched = [];
        columns.forEach(function(column) {
            const index = searchCell(unit, column).findIndex(function(t) { return searchFold(t).text.includes(needle); });
            if (index === -1) return;
            matched.push(column);
            if (sentence === -1 || index < sentence) sentence = index;
        });
        if (matched.length) results.push({ row: row, sentence: sentence, matched: matched });
    });
    return results;
}

function renderSearch() {
    const lesson = searchLesson();
    if (!lesson || !search) return;
    const available = searchAvailableColumns(lesson);
    const label = { l2: (lesson.l2Code || "L2").split("-")[0].toUpperCase(),
                    l1: (lesson.l1Code || "L1").split("-")[0].toUpperCase(), l3: "C" };

    ["in", "show"].forEach(function(row) {
        const chosen = searchChosen(row, available);
        document.getElementById("search-" + row).innerHTML = available.map(function(c) {
            const on = chosen.indexOf(c) !== -1;
            return '<button type="button" class="search-chip' + (on ? " on" : "") + '" data-row="' + row +
                   '" data-column="' + c + '" aria-pressed="' + on + '">' + escapeHtml(label[c]) + "</button>";
        }).join("");
    });

    const query = search.query.trim();
    search.found = findSearchResults(lesson, query);
    const count = search.found.length;
    document.getElementById("search-lesson-name").textContent = lesson.title;
    document.getElementById("search-actions").hidden = (count === 0);
    document.getElementById("search-count").textContent =
        !query ? "" : count === 0 ? "No matches" : count + (count === 1 ? " matching row" : " matching rows");

    if (!query) {
        const history = loadSearchHistory();
        searchResults.innerHTML = history.length === 0 ? "" :
            '<div class="search-label">Recent searches</div>' +
            history.map(function(q) {
                return '<button type="button" class="search-recent" data-query="' + escapeHtml(q).replace(/"/g, "&quot;") + '">' +
                       escapeHtml(q) + "</button>";
            }).join("") +
            '<button type="button" class="review-link" id="search-history-clear">Clear history</button>';
        return;
    }

    const needle = searchFold(query).text;
    const show = searchChosen("show", available);
    const searched = searchChosen("in", available);
    const codes = { l2: lesson.l2Code, l1: lesson.l1Code, l3: "" };
    let html = search.found.slice(0, search.shown).map(function(result) {
        const unit = lesson.units[result.row];
        const filled = available.filter(function(c) { return searchCell(unit, c).some(Boolean); });
        const hidden = filled.filter(function(c) { return show.indexOf(c) === -1; });
        const open = search.open.has(result.row);
        const lines = filled.filter(function(c) { return open || show.indexOf(c) !== -1; }).map(function(c) {
            const mark = searched.indexOf(c) !== -1 ? needle : "";
            return '<span class="search-line search-' + c + '"' + (codes[c] ? ' lang="' + escapeHtml(codes[c]) + '"' : "") + ">" +
                   searchCell(unit, c).filter(Boolean).map(function(t) { return searchMarkHtml(t, mark); }).join(" ") + "</span>";
        }).join("") || '<span class="search-line search-none">Nothing to show in the chosen text</span>';
        return '<div class="search-row" data-row="' + result.row + '">' +
            '<button type="button" class="search-go"><span class="review-row-number">' + (result.row + 1) + "</span>" +
            '<span class="search-lines">' + lines + "</span></button>" +
            (hidden.length ? '<button type="button" class="icon-btn search-more" aria-expanded="' + open + '" aria-label="' +
                (open ? "Hide the rest" : "Show the rest") + '"><svg width="18" height="18"><use href="#i-chevron-' +
                (open ? "up" : "down") + '"/></svg></button>' : "") +
            "</div>";
    }).join("");
    if (count > search.shown) html += '<button type="button" class="sheet-button search-show-more">Show more</button>';
    searchResults.innerHTML = html;
}

function newSearchQuery(query) {
    search.query = query;
    search.open = new Set();
    search.shown = SEARCH_PAGE_SIZE;
    renderSearch();
    searchResults.scrollTop = 0;
}

// resume: come back to the results you were looking at
function openSearch(resume) {
    const lesson = searchLesson();
    if (!lesson) return;
    const again = resume && search && search.lessonId === lesson.id;
    if (!again) search = { lessonId: lesson.id, query: "", found: [], open: new Set(), shown: SEARCH_PAGE_SIZE };
    const scroll = again ? search.scroll || 0 : 0;
    searchInput.value = search.query;
    searchPanel.hidden = false;
    renderSearch();
    searchResults.scrollTop = scroll;
    if (!again) searchInput.focus();
}

function closeSearch() {
    if (search) search.scroll = searchResults.scrollTop;
    searchInput.blur();
    searchPanel.hidden = true;
}

function stopReaderSpeech() {
    cancelSpeech();
    isSpeaking = false;
    ttsStopped = false;
    setTtsButtonState("play");
}

// ── Looking at a result ────────────────────────────────────────
// Shows the bar that fits: looking at one result, reading all of them, or nothing.
function updateSearchBar() {
    const reading = shuffleOn && shuffleRun && shuffleRun.setup.which === "search";
    const show = !!(searchPeek || reading);
    document.getElementById("search-bar").hidden = !show;
    document.getElementById("search-continue").hidden = !searchPeek;
    readerScreen.classList.toggle("search-bar-open", show);
}

function jumpToSearchResult(result) {
    const lesson = searchLesson();
    if (!lesson) return;
    rememberSearch();
    closeSearch();
    stopReaderSpeech();
    exitReadCopy(true);
    if (shuffleOn) stopShuffleRepeat();                     // results are shown in the lesson's own order
    if (!searchPeek) {
        saveCurrentPosition();                              // your place, kept safe while you look
        searchPeek = { back: { sentence: currentGlobalSentence(), mode: displayMode, onEnd: !!pages[currentPage]?.isEnd } };
    }
    searchPeek.hit = readingUnits.slice(0, result.row).reduce(function(sum, u) { return sum + u.l2.length; }, 0) +
                     Math.min(result.sentence, readingUnits[result.row].l2.length - 1);
    updateSearchBar();
    paginateReadingUnits();                                 // the bar takes a little room
    const place = locateGlobalSentence(searchPeek.hit);
    currentPage = place.page;
    currentSentenceIndex = place.sentence;
    // Show a view that contains the match (the one you are in, if it does)
    const italic = russianItalicsEnabled && /^ru(-|$)/i.test(lesson.l2Code || "");
    const here = displayMode === 1 ? "l1" : displayMode === 2 ? "l2" : (italic ? "l2" : "l3");
    if (result.matched.indexOf(here) === -1) displayMode = { l2: 2, l1: 1, l3: 0 }[result.matched[0]];
    lastPageKey = "";
    displayPage();
}

function continueFromResult() {
    if (!searchPeek) return;
    searchPeek = null;
    updateSearchBar();
    paginateReadingUnits();
    displayPage();
    saveCurrentPosition();
}

function backToMyPlace() {
    if (!searchPeek) { stopShuffleRepeat(); return; }       // reading all the results
    const back = searchPeek.back;
    stopReaderSpeech();
    searchPeek = null;
    updateSearchBar();
    paginateReadingUnits();
    const place = locateGlobalSentence(back.sentence);
    currentPage = back.onEnd ? pages.length - 1 : place.page;
    currentSentenceIndex = back.onEnd ? 0 : place.sentence;
    displayMode = (back.mode === 0 && !thirdModeEnabled) ? 2 : back.mode;
    lastPageKey = "";
    displayPage();
    saveCurrentPosition();
}

function readSearchResults() {
    if (!search || search.found.length === 0) return;
    rememberSearch();
    const setup = { which: "search", rows: search.found.map(function(r) { return r.row; }),
                    query: search.query.trim(), order: "inorder", times: 1 };
    closeSearch();
    exitReadCopy(true);
    startShuffleRepeat(setup);
}

function reviewSearchResults() {
    if (!search || search.found.length === 0) return;
    rememberSearch();
    const rows = search.found.map(function(r) { return r.row; });
    closeSearch();
    stopReaderSpeech();
    openReviewPanel(currentLessonId);
    Object.assign(reviewSetup, { which: "search", rows: rows, count: 0, order: "order" });
    renderReviewPanel();
}

document.getElementById("goto-search").addEventListener("click", function() {
    closeGotoPanel();
    openSearch(false);
});
searchInput.addEventListener("input", function() { if (search) newSearchQuery(searchInput.value); });
searchInput.addEventListener("keydown", function(event) {
    if (event.key === "Enter") { event.preventDefault(); rememberSearch(); searchInput.blur(); }
});
searchPanel.addEventListener("click", function(event) {
    const target = event.target;
    if (target === searchPanel || target.closest("#search-close")) { closeSearch(); return; }
    const chip = target.closest(".search-chip");
    if (chip) { toggleSearchChip(chip.dataset.row, chip.dataset.column); renderSearch(); return; }
    const recent = target.closest(".search-recent");
    if (recent) { searchInput.value = recent.dataset.query; newSearchQuery(recent.dataset.query); rememberSearch(); return; }
    if (target.closest("#search-history-clear")) {
        try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch (e) {}
        renderSearch();
        return;
    }
    if (target.closest("#search-read")) { readSearchResults(); return; }
    if (target.closest("#search-review")) { reviewSearchResults(); return; }
    if (target.closest(".search-show-more")) { search.shown += SEARCH_PAGE_SIZE; renderSearch(); return; }
    const row = target.closest(".search-row");
    if (!row) return;
    const number = parseInt(row.dataset.row, 10);
    if (target.closest(".search-more")) {
        if (search.open.has(number)) search.open.delete(number); else search.open.add(number);
        const scroll = searchResults.scrollTop;
        renderSearch();
        searchResults.scrollTop = scroll;
        return;
    }
    const result = search.found.find(function(r) { return r.row === number; });
    if (result) jumpToSearchResult(result);
});
document.getElementById("search-back-results").addEventListener("click", function() {
    stopReaderSpeech();
    openSearch(true);
});
document.getElementById("search-back-place").addEventListener("click", backToMyPlace);
document.getElementById("search-continue").addEventListener("click", continueFromResult);

// ═══════════════════════════════════════════════════════════════
//  RESIZE
// ═══════════════════════════════════════════════════════════════

let resizeTimer = null;
window.addEventListener("resize", function() {
    if (readerScreen.hidden) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function() {
        if (readerScreen.hidden) return;
        // Phone address bars sliding in and out fire "resize" without
        // changing the text box at all. Only re-flow when it really changed.
        if (readingArea.clientWidth === lastPaginatedWidth &&
            readingArea.clientHeight === lastPaginatedHeight) return;
        paginateReadingUnits();
        displayPage();
    }, 200);
});

// Every open box (Settings, Go to page, the Review start box...) gets a history entry of
// its own, so the phone's Back button closes just that box. Without this, Back at the top
// level leaves the app. The entry is added when the first box opens, and taken away again
// if the box is closed some other way (its cross, tapping outside, Escape).
const modalPanels = [settingsPanel, importPanel, gotoPanel, bookmarksPanel, languagesPanel, colourPanel, linebreakPanel, repeatPanel, searchPanel, lessonMenuPanel, lessonChangePanel, groupEditPanel, languagePickerPanel, reviewPanel, messagePanel];
let modalEntryPushed = false;       // is there a history entry belonging to the open boxes?
let ignoreNextPop = false;          // the next "Back" is one we made ourselves

const modalObserver = new MutationObserver(function() {
    const open = modalPanels.some(function(panel) { return !panel.hidden; });
    if (open && !modalEntryPushed) {
        history.pushState({ view: "box" }, "", location.hash || "#home");
        modalEntryPushed = true;
    } else if (!open && modalEntryPushed) {
        modalEntryPushed = false;
        ignoreNextPop = true;
        history.back();
    }
});
modalPanels.forEach(function(panel) {
    modalObserver.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
});

// Closes the box that is on top (the later ones in this list sit above the earlier ones).
function closeTopModal() {
    if (!messagePanel.hidden) { messagePanel.hidden = true; return; }
    if (!repeatPanel.hidden) { repeatPanel.hidden = true; return; }
    if (!linebreakPanel.hidden) { linebreakPanel.hidden = true; return; }
    if (!colourPanel.hidden) { colourPanel.hidden = true; return; }
    if (!languagePickerPanel.hidden) { languagePickerPanel.hidden = true; return; }
    if (!groupEditPanel.hidden) { groupEditPanel.hidden = true; return; }
    if (!lessonChangePanel.hidden) { lessonChangePanel.hidden = true; return; }
    if (!reviewPanel.hidden) { reviewPanel.hidden = true; return; }
    if (!searchPanel.hidden) { closeSearch(); return; }
    if (!bookmarksPanel.hidden) { bookmarksPanel.hidden = true; return; }
    if (!gotoPanel.hidden) { gotoPanel.hidden = true; return; }
    if (!languagesPanel.hidden) { languagesPanel.hidden = true; return; }
    if (!lessonMenuPanel.hidden) { closeLessonMenu(); return; }
    if (!importPanel.hidden) { importPanel.hidden = true; return; }
    if (!settingsPanel.hidden) { settingsPanel.hidden = true; return; }
}

// Moving to another screen while a box is open: the box's entry becomes the screen's entry.
function pushScreenState(state, hash) {
    if (modalEntryPushed) {
        history.replaceState(state, '', hash);
        modalEntryPushed = false;
    } else {
        history.pushState(state, '', hash);
    }
}

window.addEventListener('popstate', function(event) {
    if (ignoreNextPop) { ignoreNextPop = false; return; }
    if (modalEntryPushed) {
        // Back was pressed with a box open: close that box and stay where we are
        modalEntryPushed = false;
        closeTopModal();
        return;
    }
    if (!reviewScreen.hidden) {
        // Leaving a review: back to the reading screen if it was started there, otherwise Home
        const finished = endReviewSession();
        if (finished && finished.source === "reader" && !finished.pileGone) {
            returnToReaderAfterReview(finished);
        } else {
            if (finished && finished.pileGone) currentLessonId = null;
            goHome();
        }
        return;
    }
    if (!readerScreen.hidden) {
        // We were in the reader, so transition to Home
        goHome();
    } else {
        // We are already on the Home screen.
        // Trap the back button so the app doesn't close.
        history.pushState({ view: 'home' }, '', '#home');
    }
});

// ═══════════════════════════════════════════════════════════════
//  BOOT
// ═══════════════════════════════════════════════════════════════

library = loadLibrary();
seedLibraryIfEmpty();

(function addBuildStamp() {
    const body = settingsPanel.querySelector(".modal-body");
    if (!body) return;
    const stamp = document.createElement("div");
    stamp.textContent = "Build " + APP_BUILD;
    stamp.style.cssText = "text-align:center;color:#555;font-size:11px;padding:8px 0 24px;";
    body.appendChild(stamp);

    // A second small line under the build number: is offline mode working?
    offlineStatusEl = document.createElement("div");
    offlineStatusEl.style.cssText = "text-align:center;color:#555;font-size:11px;padding:0 0 24px;margin-top:-16px;";
    body.appendChild(offlineStatusEl);
})();

// ═══════════════════════════════════════════════════════════════
//  OFFLINE MODE (service worker)
// ═══════════════════════════════════════════════════════════════
// sw.js keeps a copy of the app on the phone. New versions are downloaded
// quietly in the background and only take over once the app has been fully
// closed and reopened, so nothing changes while you are in the middle of a lesson.

async function offlineStatusText() {
    if (!("serviceWorker" in navigator) || !window.caches) {
        return "Offline mode is not available in this browser";
    }
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return "Offline: setting up\u2026";
    if (reg.waiting && navigator.serviceWorker.controller) {
        return "Update downloaded \u2014 it starts next time you close and reopen the app";
    }
    if (reg.installing) return "Offline: saving the app\u2026";
    if (!navigator.serviceWorker.controller) return "Offline: almost ready \u2014 reopen the app once";
    const appCopy = await caches.match("app.js", { ignoreSearch: true });
    if (!appCopy) return "Offline: not saved yet";
    const readerCopy = await caches.match("xlsx.full.min.js", { ignoreSearch: true });
    return readerCopy
        ? "Offline ready"
        : "Offline ready, but importing lessons needs internet (spreadsheet reader file not found)";
}

function refreshOfflineStatus() {
    if (!offlineStatusEl) return;
    offlineStatusText()
        .then(function(text) { offlineStatusEl.textContent = text; })
        .catch(function() { offlineStatusEl.textContent = "Offline: status unknown"; });
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", refreshOfflineStatus);
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
        .then(function(reg) {
            reg.update().catch(function() {});   // look for a newer version now
            reg.addEventListener("updatefound", function() {
                const worker = reg.installing;
                if (!worker) return;
                worker.addEventListener("statechange", refreshOfflineStatus);
            });
            refreshOfflineStatus();
        })
        .catch(function(err) {
            if (typeof ttsLog === "function") ttsLog("service worker: " + err);
        });
}

// Set the initial history state
history.replaceState({ view: 'home' }, '', '#home');

showHomeScreen();

document.addEventListener("visibilitychange", function() {
    if (document.visibilityState === "hidden") saveCurrentPosition();
});

window.addEventListener("pagehide", function() {
    saveCurrentPosition();
    window.speechSynthesis.cancel();
});