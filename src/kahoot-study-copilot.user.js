// ==UserScript==
// @name         Kahoot Study Companion
// @name:fr      Kahoot Study Companion — révision assistée
// @namespace    https://kahoot-study.local/
// @version      1.0.0
// @description  Ajoute une pastille ✓ discrète à côté des réponses confirmées par VOTRE banque locale (quiz d'entraînement, démonstration, corrigé personnel). Aucune donnée cachée lue, aucun clic, aucun appel réseau.
// @description:fr Ajoute une pastille ✓ discrète à côté des réponses confirmées par VOTRE banque locale (quiz d'entraînement, démonstration, corrigé personnel). Aucune donnée cachée lue, aucun clic, aucun appel réseau.
// @match        https://kahoot.it/*
// @match        https://play.kahoot.it/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

/*
 * Kahoot Study Companion — rôle et limites
 * ----------------------------------------
 * Ce script ne « devine » jamais une réponse et n'exploite aucune faille de Kahoot.
 * La bonne réponse vient EXCLUSIVEMENT de la banque locale `state.bank`, que
 * l'utilisateur fournit (ses propres quiz, un corrigé d'entraînement, une démo).
 *
 * Ce qu'il fait :
 *   1. lit le titre de la question et le texte des réponses affichées ;
 *   2. retrouve la question correspondante dans la banque locale (texte normalisé
 *      + similarité de Dice, avec garde-fous anti-ambiguïté) ;
 *   3. pose une pastille ✓ en surimpression sur la ou les bonnes réponses.
 *
 * Ce qu'il ne fait pas :
 *   - aucun accès réseau (pas de fetch/XHR/WebSocket, pas de @connect) ;
 *   - aucun eval / new Function / innerHTML ;
 *   - aucun clic, aucune modification des réponses ni des gestionnaires Kahoot ;
 *   - aucune lecture d'état interne, de cookie ou de donnée non affichée à l'écran.
 *
 * Architecture (sections ci-dessous) :
 *   Utilitaires → Banque & réglages → Adaptateur DOM Kahoot → Détection →
 *   Correspondance → Rendu de la pastille → Cycle de vie (observer) → Menu.
 */

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constantes
  // ---------------------------------------------------------------------------

  const ACTIVE_ATTR = 'data-kahoot-study-active';
  const BADGE_ATTR = 'data-kahoot-study-badge';
  const POSITIONED_ATTR = 'data-kahoot-study-positioned';

  const STORAGE_BANK_KEY = 'kahootStudy.bank.v1';
  const STORAGE_SETTINGS_KEY = 'kahootStudy.settings.v1';

  const SCAN_DEBOUNCE_MS = 90;
  const MIN_FUZZY_LENGTH = 12;   // en dessous, seule une égalité exacte est acceptée
  const MIN_MATCH_MARGIN = 0.04; // écart minimal entre les 2 meilleures questions
  const MAX_BANK_QUESTIONS = 2000;
  const MAX_QUESTION_LENGTH = 500;
  const MAX_CORRECT_PER_QUESTION = 20;

  const DEFAULT_BANK = Object.freeze({ version: 1, questions: [] });
  const DEFAULT_SETTINGS = Object.freeze({ enabled: true, threshold: 0.86, debug: false });

  // Sélecteurs Kahoot (issus du bundle public du lecteur ; texte de secours si absents).
  const SELECTORS = Object.freeze({
    title: [
      '[data-functional-selector="block-title"]',
      '[data-functional-selector="question-block-title"]',
    ],
    answers: '[data-functional-selector^="answer-"]',
    answerText: '[data-functional-selector^="question-choice-text-"]',
  });

  // ---------------------------------------------------------------------------
  // Utilitaires
  // ---------------------------------------------------------------------------

  /** Journalisation discrète et limitée en fréquence : jamais d'erreur non gérée. */
  const logState = { lastWarnAt: 0, debug: false };
  function warn(message, error) {
    try {
      if (logState.debug && error) {
        console.warn('[Kahoot Study] ' + message, error);
        return;
      }
      const now = Date.now();
      if (now - logState.lastWarnAt < 5000) return;
      logState.lastWarnAt = now;
      console.warn('[Kahoot Study] ' + message);
    } catch (_) {
      /* console indisponible : on reste silencieux */
    }
  }

  function parseJson(text, fallback) {
    try {
      return JSON.parse(text);
    } catch (error) {
      warn('données JSON illisibles, valeurs par défaut utilisées', error);
      return fallback;
    }
  }

  /**
   * Normalise un texte pour la comparaison : minuscules, accents retirés,
   * ponctuation et espaces unifiés. Insensible à la casse, aux accents et aux
   * apostrophes typographiques.
   */
  function normalizeText(value) {
    if (typeof value !== 'string') return '';
    let text = value;
    try {
      text = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    } catch (_) {
      /* String.prototype.normalize absent (navigateur très ancien) */
    }
    return text
      .toLowerCase()
      .replace(/[’‘`´]/g, "'")
      .replace(/[^a-z0-9']+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Similarité de Sørensen–Dice sur les bigrammes (0 = rien en commun, 1 = identique). */
  function diceCoefficient(a, b) {
    if (a === b) return a ? 1 : 0;
    if (a.length < 2 || b.length < 2) return 0;
    const pairs = new Map();
    for (let i = 0; i < a.length - 1; i += 1) {
      const bigram = a.slice(i, i + 2);
      pairs.set(bigram, (pairs.get(bigram) || 0) + 1);
    }
    let intersections = 0;
    for (let i = 0; i < b.length - 1; i += 1) {
      const bigram = b.slice(i, i + 2);
      const count = pairs.get(bigram) || 0;
      if (count > 0) {
        pairs.set(bigram, count - 1);
        intersections += 1;
      }
    }
    return (2 * intersections) / (a.length - 1 + (b.length - 1));
  }

  function toTrimmedString(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  // ---------------------------------------------------------------------------
  // Stockage (GM_* en priorité, repli localStorage) et validation des données
  // ---------------------------------------------------------------------------

  function readStore(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        const stored = GM_getValue(key, undefined);
        if (stored !== undefined && stored !== null) {
          if (typeof stored === 'string') return parseJson(stored, fallback);
          if (typeof stored === 'object') return stored;
        }
        return fallback;
      }
    } catch (error) {
      warn('lecture du stockage Violentmonkey impossible', error);
    }
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? parseJson(raw, fallback) : fallback;
    } catch (error) {
      warn('stockage local indisponible', error);
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return true;
      }
    } catch (error) {
      warn('écriture du stockage Violentmonkey impossible', error);
    }
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      warn('écriture du stockage local impossible', error);
      return false;
    }
  }

  /** Nettoie et borne une banque fournie par l'utilisateur. Ne lève jamais. */
  function sanitizeBank(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const rawQuestions = Array.isArray(source.questions) ? source.questions : [];
    const questions = [];
    for (const item of rawQuestions.slice(0, MAX_BANK_QUESTIONS)) {
      if (!item || typeof item !== 'object') continue;
      const question = toTrimmedString(item.question).slice(0, MAX_QUESTION_LENGTH);
      if (!question) continue;

      let correctSource = [];
      if (Array.isArray(item.correct)) correctSource = item.correct;
      else if (typeof item.correct === 'string') correctSource = [item.correct];
      const correct = [];
      const seen = new Set();
      for (const answer of correctSource.slice(0, MAX_CORRECT_PER_QUESTION)) {
        const text = toTrimmedString(answer);
        const key = normalizeText(text);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        correct.push(text);
      }
      if (!correct.length) continue;

      questions.push({ question, correct });
    }
    return { version: 1, questions };
  }

  function sanitizeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const threshold = typeof source.threshold === 'number' && source.threshold >= 0.5 && source.threshold <= 1
      ? source.threshold
      : DEFAULT_SETTINGS.threshold;
    return {
      enabled: source.enabled !== false,
      threshold,
      debug: source.debug === true,
    };
  }

  // ---------------------------------------------------------------------------
  // Adaptateur DOM Kahoot : lecture seule
  // ---------------------------------------------------------------------------

  function isVisible(element) {
    if (!element || element.nodeType !== 1 || !element.isConnected) return false;
    try {
      const style = window.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (Number(style.opacity) === 0) return false;
      return element.getClientRects().length > 0;
    } catch (_) {
      return false;
    }
  }

  /** Titre de la question affichée (page joueur : `block-title`). */
  function readQuestionTitle() {
    for (const selector of SELECTORS.title) {
      let nodes;
      try {
        nodes = document.querySelectorAll(selector);
      } catch (_) {
        continue;
      }
      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const text = toTrimmedString(node.textContent || '');
        if (text) return text;
      }
    }
    return '';
  }

  /**
   * Texte d'une réponse. On privilégie le libellé dédié Kahoot
   * (`question-choice-text-N`) ; sinon on retombe sur le texte du bouton, en
   * excluant notre propre pastille pour garder une signature stable.
   */
  function readChoiceText(button) {
    const label = button.querySelector(SELECTORS.answerText);
    if (label) return toTrimmedString(label.textContent || '');
    const clone = button.cloneNode(true);
    for (const badge of clone.querySelectorAll('[' + BADGE_ATTR + ']')) badge.remove();
    return toTrimmedString(clone.textContent || '');
  }

  /**
   * Réponses actuellement affichées. On cible `answer-N` (bouton de réponse) et
   * on ignore tout le reste (compteurs, titres, écrans masqués d'une transition).
   */
  function collectChoices() {
    const choices = [];
    let nodes;
    try {
      nodes = document.querySelectorAll(SELECTORS.answers);
    } catch (error) {
      warn('sélecteur des réponses indisponible', error);
      return choices;
    }
    for (const node of nodes) {
      const selector = node.getAttribute('data-functional-selector') || '';
      if (!/^answer-\d+$/.test(selector)) continue;
      if (!isVisible(node)) continue;
      const text = readChoiceText(node);
      choices.push({ element: node, selector, text, key: normalizeText(text) });
    }
    return choices;
  }

  // ---------------------------------------------------------------------------
  // Correspondance question ↔ banque locale
  // ---------------------------------------------------------------------------

  /**
   * Retourne l'entrée de banque correspondant à la question affichée, ou null.
   * Règles :
   *   - égalité exacte des textes normalisés → retenue ;
   *   - sinon similarité de Dice, autorisée seulement au-delà de MIN_FUZZY_LENGTH ;
   *   - score ≥ seuil, marge suffisante sur la 2e meilleure question, et aucune
   *     égalité stricte entre deux entrées (banque ambiguë → aucune pastille).
   */
  function matchQuestion(bank, rawTitle, threshold) {
    const title = normalizeText(rawTitle);
    if (!title) return null;
    let best = null;
    let secondScore = -1;
    for (const entry of bank.questions) {
      const target = normalizeText(entry.question);
      if (!target) continue;
      let score = 0;
      if (target === title) {
        score = 1;
      } else if (title.length >= MIN_FUZZY_LENGTH && target.length >= MIN_FUZZY_LENGTH) {
        score = diceCoefficient(title, target);
      }
      if (!best || score > best.score) {
        if (best) secondScore = Math.max(secondScore, best.score);
        best = { entry, score };
      } else if (score > secondScore) {
        secondScore = score;
      }
    }
    if (!best || best.score < threshold) return null;
    if (secondScore >= 0 && best.score - secondScore < MIN_MATCH_MARGIN) return null;
    return best;
  }

  // ---------------------------------------------------------------------------
  // Rendu de la pastille (surimpression, sans modifier la mise en page)
  // ---------------------------------------------------------------------------

  let renderedBadges = []; // [{ element, badge }]

  function createBadge() {
    const badge = document.createElement('span');
    badge.setAttribute(BADGE_ATTR, '1');
    badge.setAttribute('aria-hidden', 'true');
    badge.title = 'Réponse confirmée par votre banque locale';
    badge.textContent = '✓';
    badge.style.position = 'absolute';
    badge.style.insetInlineEnd = '10px';
    badge.style.top = '50%';
    badge.style.transform = 'translateY(-50%)';
    badge.style.display = 'flex';
    badge.style.alignItems = 'center';
    badge.style.justifyContent = 'center';
    badge.style.width = '22px';
    badge.style.height = '22px';
    badge.style.borderRadius = '50%';
    badge.style.background = '#ffffff';
    badge.style.color = '#15803d';
    badge.style.border = '1px solid rgba(21, 128, 61, 0.45)';
    badge.style.boxShadow = '0 1px 3px rgba(0, 0, 0, 0.28)';
    badge.style.font = '700 14px/1 system-ui, -apple-system, "Segoe UI", sans-serif';
    badge.style.pointerEvents = 'none';
    badge.style.zIndex = '5';
    badge.style.opacity = '0.95';
    return badge;
  }

  function addBadge(choice) {
    const element = choice.element;
    for (const old of element.querySelectorAll('[' + BADGE_ATTR + ']')) old.remove();
    if (window.getComputedStyle(element).position === 'static') {
      // Mémorise la valeur inline d'origine pour la restaurer proprement.
      element.setAttribute(POSITIONED_ATTR, element.style.position || '');
      element.style.position = 'relative';
    }
    const badge = createBadge();
    element.appendChild(badge);
    renderedBadges.push({ element, badge });
  }

  /** Retire toutes nos pastilles et restaure les styles inline modifiés. */
  function clearBadges() {
    for (const item of renderedBadges) {
      try {
        if (item.badge.parentNode) item.badge.remove();
        if (item.element.hasAttribute(POSITIONED_ATTR)) {
          item.element.style.position = item.element.getAttribute(POSITIONED_ATTR) || '';
          item.element.removeAttribute(POSITIONED_ATTR);
        }
      } catch (_) {
        /* élément déjà retiré par la page */
      }
    }
    renderedBadges = [];
    // Nettoyage défensif des restes éventuels (page réécrite pendant le rendu).
    for (const node of document.querySelectorAll('[' + BADGE_ATTR + ']')) node.remove();
    for (const node of document.querySelectorAll('[' + POSITIONED_ATTR + ']')) {
      node.style.position = node.getAttribute(POSITIONED_ATTR) || '';
      node.removeAttribute(POSITIONED_ATTR);
    }
  }

  function badgesIntact() {
    if (!renderedBadges.length) return false;
    for (const item of renderedBadges) {
      if (!item.element.isConnected || item.badge.parentNode !== item.element) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Détection et cycle de vie
  // ---------------------------------------------------------------------------

  const state = {
    bank: { version: 1, questions: [] },
    settings: { enabled: true, threshold: DEFAULT_SETTINGS.threshold, debug: false },
    observer: null,
    scanTimer: 0,
    lastSignature: '',
    lastHadMatch: false,
    started: false,
  };

  function buildSignature(title, choices) {
    const titleKey = normalizeText(title);
    return titleKey + '::' + choices.map((choice) => choice.key).join('::');
  }

  /**
   * Cœur du script : lit l'écran, décide, rend. Idempotent.
   * - rien à afficher → pastilles retirées ;
   * - même écran et pastilles intactes → aucun travail (zéro doublon, zéro boucle) ;
   * - nouvel écran → anciennes pastilles retirées puis rendu de la nouvelle.
   */
  function scan() {
    if (!state.settings.enabled) return;
    const title = readQuestionTitle();
    const choices = collectChoices();

    if (!title || choices.length < 2) {
      if (state.lastSignature || renderedBadges.length) {
        clearBadges();
        state.lastSignature = '';
        state.lastHadMatch = false;
      }
      return;
    }

    const signature = buildSignature(title, choices);
    if (signature === state.lastSignature) {
      if (state.lastHadMatch ? badgesIntact() : renderedBadges.length === 0) return;
    }

    clearBadges();
    state.lastSignature = signature;
    state.lastHadMatch = false;

    const match = matchQuestion(state.bank, title, state.settings.threshold);
    if (!match) return;

    // Une réponse n'est marquée que si son texte est unique parmi les options.
    const occurrences = new Map();
    for (const choice of choices) occurrences.set(choice.key, (occurrences.get(choice.key) || 0) + 1);

    const correctKeys = new Set(match.entry.correct.map(normalizeText).filter(Boolean));
    let added = 0;
    for (const choice of choices) {
      if (!choice.key || !correctKeys.has(choice.key)) continue;
      if ((occurrences.get(choice.key) || 0) > 1) continue;
      addBadge(choice);
      added += 1;
    }
    state.lastHadMatch = added > 0;
  }

  function scheduleScan() {
    if (state.scanTimer) return;
    state.scanTimer = window.setTimeout(() => {
      state.scanTimer = 0;
      scan();
    }, SCAN_DEBOUNCE_MS);
  }

  function onViewportChange() {
    scheduleScan();
  }

  function stop() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.scanTimer) {
      window.clearTimeout(state.scanTimer);
      state.scanTimer = 0;
    }
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('orientationchange', onViewportChange);
    document.removeEventListener('scroll', scheduleScan, true);
    clearBadges();
    state.lastSignature = '';
    state.lastHadMatch = false;
    state.started = false;
  }

  function start() {
    stop();
    state.bank = sanitizeBank(readStore(STORAGE_BANK_KEY, DEFAULT_BANK));
    state.settings = sanitizeSettings(readStore(STORAGE_SETTINGS_KEY, DEFAULT_SETTINGS));
    logState.debug = state.settings.debug;
    if (!state.settings.enabled) return;

    state.observer = new MutationObserver(scheduleScan);
    state.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('orientationchange', onViewportChange, { passive: true });
    // Le défilement déplace les boutons positionnés en absolu : on recalcule.
    document.addEventListener('scroll', scheduleScan, { capture: true, passive: true });
    state.started = true;
    scan();
  }

  // ---------------------------------------------------------------------------
  // Menu Violentmonkey (import de banque, activation, état)
  // ---------------------------------------------------------------------------

  function importBankFromPrompt() {
    let input = null;
    try {
      input = window.prompt('Collez votre banque JSON : {"questions":[{"question":"…","correct":["…"]}]}');
    } catch (_) {
      return;
    }
    if (!input) return;
    let parsed;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      window.alert('JSON invalide : ' + (error && error.message ? error.message : 'format incorrect'));
      return;
    }
    const bank = sanitizeBank(parsed);
    if (!bank.questions.length) {
      window.alert('Aucune question valide trouvée (champs "question" et "correct" requis).');
      return;
    }
    if (!writeStore(STORAGE_BANK_KEY, bank)) {
      window.alert('Impossible d’enregistrer la banque localement.');
      return;
    }
    state.bank = bank;
    state.lastSignature = '';
    state.lastHadMatch = false;
    scan();
    window.alert(bank.questions.length + ' question(s) importée(s) dans la banque locale.');
  }

  function toggleEnabled() {
    state.settings = sanitizeSettings({
      enabled: !state.settings.enabled,
      threshold: state.settings.threshold,
      debug: state.settings.debug,
    });
    writeStore(STORAGE_SETTINGS_KEY, state.settings);
    if (state.settings.enabled) start();
    else stop();
  }

  function showStatus() {
    window.alert(
      'Kahoot Study Companion\n' +
      'Pastilles : ' + (state.settings.enabled ? 'activées' : 'désactivées') + '\n' +
      'Questions en banque : ' + state.bank.questions.length + '\n' +
      'Seuil de similarité : ' + state.settings.threshold + '\n' +
      'Pastilles affichées : ' + renderedBadges.length
    );
  }

  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    try {
      GM_registerMenuCommand('Importer une banque JSON…', importBankFromPrompt);
      GM_registerMenuCommand('Activer / désactiver les pastilles', toggleEnabled);
      GM_registerMenuCommand('Afficher l’état', showStatus);
    } catch (error) {
      warn('menu Violentmonkey indisponible', error);
    }
  }

  // ---------------------------------------------------------------------------
  // Initialisation (une seule instance par page)
  // ---------------------------------------------------------------------------

  function init() {
    if (document.documentElement.hasAttribute(ACTIVE_ATTR)) return;
    document.documentElement.setAttribute(ACTIVE_ATTR, '1');
    registerMenu();
    start();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
