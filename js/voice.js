'use strict';
/*
 * Dyktowanie wyników głosem (telefon / tablet).
 * Web Speech API (SpeechRecognition), język polski. Rozpoznawanie działa w krótkich
 * sesjach – po każdej wypowiedzi (albo ciszy) gra sama zaczyna słuchać od nowa.
 * Liczby mogą przyjść jako cyfry („56”) albo słowa („pięćdziesiąt sześć”).
 */

/* ------------------------------------------------------------------ */
/* Polskie liczebniki -> liczby                                          */
/* ------------------------------------------------------------------ */

const PL_NUMBER_WORDS = (() => {
  const m = {};
  const add = (v, ...words) => words.forEach(w => { m[w] = v; });
  add(0, 'zero');
  add(1, 'jeden', 'jedna', 'jedno');
  add(2, 'dwa', 'dwie', 'dwoje');
  add(3, 'trzy', 'troje');
  add(4, 'cztery', 'czworo');
  add(5, 'piec', 'piecio');
  add(6, 'szesc');
  add(7, 'siedem');
  add(8, 'osiem');
  add(9, 'dziewiec');
  add(10, 'dziesiec');
  add(11, 'jedenascie');
  add(12, 'dwanascie');
  add(13, 'trzynascie');
  add(14, 'czternascie');
  add(15, 'pietnascie');
  add(16, 'szesnascie');
  add(17, 'siedemnascie');
  add(18, 'osiemnascie');
  add(19, 'dziewietnascie');
  add(20, 'dwadziescia');
  add(30, 'trzydziesci');
  add(40, 'czterdziesci');
  add(50, 'piecdziesiat');
  add(60, 'szescdziesiat');
  add(70, 'siedemdziesiat');
  add(80, 'osiemdziesiat');
  add(90, 'dziewiecdziesiat');
  add(100, 'sto', 'setka');
  add(200, 'dwiescie');
  add(300, 'trzysta');
  add(400, 'czterysta');
  add(500, 'piecset');
  add(600, 'szescset');
  add(700, 'siedemset');
  add(800, 'osiemset');
  add(900, 'dziewiecset');
  return m;
})();
const PL_SCALE_WORDS = { tysiac: 1e3, tysiace: 1e3, tysiecy: 1e3, milion: 1e6, miliony: 1e6, milionow: 1e6 };

function stripPl(s) {
  return s.toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// rząd najwyższej cyfry (1 = jedności, 2 = dziesiątki, 3 = setki) i najniższej niezerowej
function numClass(v) {
  const high = String(v).length;
  let low = 1;
  if (v >= 20) { let x = v; while (x > 0 && x % 10 === 0) { x /= 10; low++; } }
  return { high, low };
}

/** Wszystkie liczby wypowiedziane w tekście, np. „sto dwadzieścia trzy i 45” -> [123, 45]. */
function parsePolishNumbers(text) {
  const s = stripPl(String(text))
    .replace(/(\d)[\s .](?=\d{3}\b)/g, '$1') // „1 000”, „1.000” -> „1000”
    .replace(/(\d),(\d)/g, '$1 $2');
  const tokens = s.match(/\d+|[a-z]+/g) || [];
  const out = [];
  let total = 0, group = 0, low = 99, any = false, lastScale = Infinity;

  const flush = () => {
    if (any) out.push(total + group);
    total = 0; group = 0; low = 99; any = false; lastScale = Infinity;
  };

  for (const tok of tokens) {
    let v = null;
    if (/^\d+$/.test(tok)) v = parseInt(tok, 10);
    else if (tok in PL_NUMBER_WORDS) v = PL_NUMBER_WORDS[tok];
    else if (tok in PL_SCALE_WORDS) {
      const sc = PL_SCALE_WORDS[tok];
      if (sc >= lastScale) flush();
      total += (group || 1) * sc;
      group = 0; low = 99; any = true; lastScale = sc;
      continue;
    } else {
      continue; // inne słowa („wynik”, „to”, „jest”) pomijamy, nie przerywają liczby
    }
    if (v >= 1000 || v === 0) { flush(); out.push(v); continue; }
    const c = numClass(v);
    if (!any || c.high >= low) flush();
    group += v; low = c.low; any = true;
  }
  flush();
  return out;
}

/* ------------------------------------------------------------------ */
/* Rozpoznawanie mowy                                                    */
/* ------------------------------------------------------------------ */

const Voice = {
  Recognition: window.SpeechRecognition || window.webkitSpeechRecognition || null,
  get supported() { return !!this.Recognition; },
  enabled: false,    // gracz włączył mikrofon
  running: false,    // trwa sesja rozpoznawania
  listening: false,  // przeglądarka faktycznie słucha (po onstart / onaudiostart)
  rec: null,
  handled: false,
  interimTimer: null,
  retryAt: 0,
  failures: 0,
  everListened: false, // mikrofon zadziałał choć raz od wczytania strony
  needsGesture: false, // przeglądarka chce dotyku, zanim znów włączy mikrofon
  // ustawiane przez grę:
  onNumbers: null,   // (alternatives: number[][]) => void
  onUnknown: null,   // (text) => void – coś usłyszane, ale bez liczby
  onError: null,     // (message) => void – mikrofon wyłączony z powodu błędu
  onChange: null,    // () => void – zmiana stanu (do odświeżenia przycisku)

  setEnabled(on) {
    this.enabled = !!on && this.supported;
    this.failures = 0;
    this.retryAt = 0;
    this.needsGesture = false;
    if (!this.enabled) this.stop();
    if (this.onChange) this.onChange();
  },

  /** Wywoływane co klatkę: słuchamy tylko wtedy, gdy gra na to czeka. */
  tick(shouldListen) {
    if (!this.enabled || !shouldListen) { if (this.running) this.stop(); return; }
    if (!this.running && !this.needsGesture && performance.now() >= this.retryAt) this.start();
  },

  /** W obsłudze dotyku: iPhone pozwala włączyć mikrofon tylko po geście użytkownika. */
  kick(shouldListen) {
    if (this.enabled && shouldListen && !this.running) { this.retryAt = 0; this.needsGesture = false; this.start(); }
  },

  start() {
    if (this.running || !this.supported) return;
    const rec = new this.Recognition();
    rec.lang = 'pl-PL';
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 5;
    this.rec = rec;
    this.handled = false;
    this.running = true;

    rec.onstart = () => { this.listening = true; this.everListened = true; if (this.onChange) this.onChange(); };
    rec.onresult = e => this.result(rec, e);
    rec.onerror = e => this.error(rec, e.error);
    rec.onend = () => {
      if (this.rec !== rec) return;
      clearTimeout(this.interimTimer);
      this.rec = null;
      this.running = false;
      this.listening = false;
      if (this.retryAt < performance.now() + 150) this.retryAt = performance.now() + 150;
      if (this.onChange) this.onChange();
    };
    try {
      rec.start();
    } catch (err) {
      this.rec = null;
      this.running = false;
      this.retryAt = performance.now() + 1000;
    }
  },

  stop() {
    clearTimeout(this.interimTimer);
    const rec = this.rec;
    this.rec = null;
    this.running = false;
    this.listening = false;
    if (rec) { try { rec.abort(); } catch (err) { /* już zatrzymane */ } }
    if (this.onChange) this.onChange();
  },

  result(rec, e) {
    if (this.rec !== rec || this.handled) return;
    this.failures = 0;
    const res = e.results[e.results.length - 1];
    if (!res) return;
    const alts = [];
    for (let i = 0; i < res.length; i++) alts.push(res[i].transcript);
    clearTimeout(this.interimTimer);
    if (res.isFinal) { this.deliver(rec, alts); return; }
    // Safari na iPhonie czasem długo nie kończy wypowiedzi – gdy tekst przestaje się
    // zmieniać, a jest w nim liczba, przyjmujemy go bez czekania na wynik końcowy
    if (parsePolishNumbers(alts[0]).length) {
      this.interimTimer = setTimeout(() => this.deliver(rec, alts), 1000);
    }
  },

  deliver(rec, alts) {
    if (this.rec !== rec || this.handled) return;
    this.handled = true;
    const nums = alts.map(parsePolishNumbers);
    if (nums.some(n => n.length)) { if (this.onNumbers) this.onNumbers(nums); }
    else if (alts[0] && alts[0].trim() && this.onUnknown) this.onUnknown(alts[0].trim());
    // od razu nowa sesja – następny wynik można mówić bez czekania
    this.retryAt = 0;
    try { rec.abort(); } catch (err) { /* już zatrzymane */ }
  },

  error(rec, code) {
    if (this.rec !== rec) return;
    const now = performance.now();
    if (code === 'no-speech' || code === 'aborted') { this.retryAt = now + 100; return; }
    if ((code === 'not-allowed' || code === 'service-not-allowed') && this.everListened) {
      // mikrofon już działał – przeglądarka (np. Safari) chce po prostu kolejnego dotyku
      this.needsGesture = true;
      if (this.onChange) this.onChange();
      return;
    }
    if (code === 'not-allowed' || code === 'service-not-allowed') {
      this.disable('Brak dostępu do mikrofonu – zezwól na mikrofon w ustawieniach przeglądarki.');
      return;
    }
    if (code === 'audio-capture') { this.disable('Nie znaleziono mikrofonu.'); return; }
    if (code === 'language-not-supported') { this.disable('To urządzenie nie rozpoznaje mowy po polsku.'); return; }
    // np. 'network' – rozpoznawanie mowy często wymaga internetu
    this.failures++;
    if (this.failures >= 4) {
      this.disable(code === 'network' ? 'Dyktowanie wymaga internetu.' : 'Dyktowanie nie działa na tym urządzeniu.');
      return;
    }
    this.retryAt = now + 800 * this.failures;
  },

  disable(message) {
    this.setEnabled(false);
    if (this.onError) this.onError(message);
  },
};
