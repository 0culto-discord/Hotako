# Kahoot Study Companion

Userscript **Violentmonkey** qui ajoute une pastille ✓ discrète à côté de la bonne réponse d'une question Kahoot, **uniquement quand cette réponse figure dans une banque locale que vous fournissez vous-même** (votre quiz, un corrigé d'entraînement, une démonstration en classe).

C'est un outil de **révision / démonstration**, pas un outil de triche : le script ne lit aucune réponse cachée de Kahoot, ne clique pas à votre place et n'appelle aucun serveur.

---

## 1. Ce que fait le script (et ce qu'il ne fait pas)

| Fait | Ne fait pas |
| --- | --- |
| Lit le titre de la question et le texte des réponses **affichés à l'écran** | Lire l'état interne, les cookies, le bundle JS ou les données non affichées de Kahoot |
| Cherche la question dans la banque locale (texte normalisé + similarité de Dice) | Deviner une réponse absente de la banque |
| Pose une pastille ✓ en surimpression (`position: absolute`, `pointer-events: none`) | Cliquer, valider, modifier une réponse ou un gestionnaire Kahoot |
| Retire l'ancienne pastille et la repose à chaque nouvelle question | Écrire des variables globales de la page (`unsafeWindow`) |
| Stocke la banque localement (`GM_getValue`/`GM_setValue`) | Envoyer quoi que ce soit sur le réseau (aucun `@connect`, `fetch`, `XHR`, `WebSocket`) |

Comportement quand l'information manque — c'est volontaire et testé :

- **question inconnue de la banque** → aucune pastille ;
- **texte de question trop éloigné** du seuil de similarité → aucune pastille ;
- **deux questions de la banque également proches** (banque ambiguë) → aucune pastille ;
- **deux options identiques** dans la question (ex. « Bleu » deux fois) → aucune pastille, car on ne saurait pas laquelle désigner ;
- **réponse correcte absente des options affichées** → aucune pastille.

## 2. Installation dans Violentmonkey

1. Ouvrez le tableau de bord Violentmonkey → bouton **+** → **Nouveau script**.
2. Effacez le contenu de l'éditeur et collez l'intégralité de `kahoot-study-copilot.user.js`.
3. `Ctrl+S` (ou **Enregistrer**). Le script apparaît sous le nom « Kahoot Study Companion » ; l'onglet **Métadonnées** doit montrer :
   - `@match https://kahoot.it/*` et `@match https://play.kahoot.it/*` ;
   - `@run-at document-idle`, `@noframes` ;
   - trois `@grant` seulement : `GM_getValue`, `GM_setValue`, `GM_registerMenuCommand`.
4. Ouvrez `https://kahoot.it/`, cliquez sur l'icône Violentmonkey : les commandes **Importer une banque JSON…**, **Activer / désactiver les pastilles** et **Afficher l'état** sont disponibles.

Aucune autre permission n'est demandée. Le script n'agit que sur les deux domaines autorisés, jamais dans les iframes.

## 3. Fournir votre banque de questions

La banque est un objet JSON stocké dans le stockage de Violentmonkey (clé `kahootStudy.bank.v1`). Format :

```json
{
  "questions": [
    { "question": "Quelle est la capitale de la France ?", "correct": ["Paris"] },
    { "question": "Quel est le plus grand océan du monde ?", "correct": ["Pacifique"] },
    { "question": "Quels sont des langages de programmation ?", "correct": ["JavaScript", "Python"] }
  ]
}
```

- `question` : le texte de la question tel qu'il s'affiche (casse, accents, ponctuation et apostrophes typographiques n'ont pas d'importance).
- `correct` : un tableau de textes **exactement tels qu'ils apparaissent dans les options** (ou une seule chaîne). L'ordre des options de Kahoot n'a aucune importance : la pastille suit le texte, pas l'index du bouton.
- Plusieurs réponses correctes sont gérées (elles reçoivent chacune une pastille).

**Import** : menu Violentmonkey → **Importer une banque JSON…** → collez le JSON dans la boîte de dialogue. Le script nettoie l'entrée (entrées sans question ou sans bonne réponse retirées, doublons supprimés, longueurs bornées à 500 caractères par question et 2 000 questions) puis confirme le nombre de questions retenues. Un JSON invalide affiche un message clair et **conserve la banque précédente**.

**Réglages** (clé `kahootStudy.settings.v1`, mêmes API de stockage) :

| Réglage | Défaut | Effet |
| --- | --- | --- |
| `enabled` | `true` | pastilles actives ; basculable depuis le menu |
| `threshold` | `0.86` | similarité minimale (0,5 à 1) pour accepter une question non identique |
| `debug` | `false` | journalise les erreurs détaillées dans la console (préfixe `[Kahoot Study]`) |

## 4. Pendant le quiz

- Dès qu'une question de la banque est reconnue, la ou les bonnes réponses portent une pastille blanche ✓ verte, collée au bord droit du bouton, sans déplacer le texte ni changer la taille du bouton.
- À la question suivante, l'ancienne pastille est retirée (et le style `position` d'origine restauré) avant que la nouvelle soit posée.
- La pastille ignore les clics (`pointer-events: none`) et les lecteurs d'écran (`aria-hidden`), ce qui ne perturbe ni la réponse de l'utilisateur ni l'accessibilité.
- Sur écran étroit, la pastille reste dans le bouton (vérifié à 390 px de large).

## 4 bis. Démonstration locale (sans Kahoot)

`index.html` est une page de démo autonome (servie par la preview) : elle dépose la banque de 7 questions dans `localStorage`, injecte le userscript tel quel dans `tests/fixture.html` affiché en iframe, et propose des boutons pour chaque scénario (4 questions sans pastille attendue comprise), l'écran de lobby, le re-rendu des libellés et le bruit DOM permanent. Le voyant en vert dans la liste des questions indique si une pastille est attendue.

Vérification de cette page dans Chromium headless (serveur HTTP local requis) : `node tests/check-preview.mjs http://127.0.0.1:3000/`. Dernier relevé : `PREVIEW OK` — Q1 « Paris », Q2 « Pacifique », Q3 aucune pastille, Q8 « JavaScript » + « Python », lobby sans pastille ni attribut résiduel, Q4 « Rome » conservée sous bruit DOM + re-rendu, mobile 390 px sans débordement, aucune erreur console.

## 5. Architecture du script

Un seul fichier, une IIFE, aucune dépendance ; sections dans l'ordre :

1. **Constantes** — attributs `data-kahoot-study-*`, clés de stockage, seuils, sélecteurs Kahoot.
2. **Utilitaires** — `normalizeText` (minuscules, accents retirés, ponctuation unifiée), `diceCoefficient` (similarité sur bigrammes), `warn` (journal limité à un message toutes les 5 s).
3. **Stockage & validation** — `readStore`/`writeStore` (API `GM_*`, repli `localStorage`), `sanitizeBank`, `sanitizeSettings` : toute donnée venue du stockage est nettoyée et bornée.
4. **Adaptateur DOM Kahoot** — lecture seule : `readQuestionTitle`, `collectChoices`, `readChoiceText`. Sélecteurs : `[data-functional-selector="block-title"]` (page joueur) puis `question-block-title` (page d'intro) ; boutons `[data-functional-selector^="answer-"]` filtrés sur `answer-<chiffre>` ; libellé `[data-functional-selector^="question-choice-text-"]`. Seuls les éléments réellement visibles sont retenus, ce qui écarte les écrans masqués pendant les transitions.
5. **Correspondance** — `matchQuestion` : égalité exacte après normalisation, sinon similarité de Dice à partir de 12 caractères, score ≥ seuil, marge d'au moins 0,04 sur la deuxième meilleure question, sinon `null`.
6. **Rendu** — `addBadge`, `clearBadges`, `badgesIntact`. Le rendu est idempotent : même écran + pastilles intactes → aucun travail ; nouvel écran → nettoyage puis pose. Le `position: relative` ajouté au bouton est mémorisé dans `data-kahoot-study-positioned` pour être restauré à l'identique.
7. **Cycle de vie** — un seul `MutationObserver` sur `document.documentElement` (`childList`, `subtree`, `characterData`), regroupé par un debounce de 90 ms (`scheduleScan`) ; rescans sur `resize`, `orientationchange` et défilement (capture, passif), car la pastille est positionnée en absolu.
8. **Menu & initialisation** — `GM_registerMenuCommand`, garde `data-kahoot-study-active` contre une double injection.

Garanties anti-conflit : aucun `eval`/`new Function`, aucun `innerHTML`, aucun écouteur de clic ou de clavier, aucun `setInterval`, aucune écriture hors des nœuds portant nos attributs `data-kahoot-study-*`, tout est encapsulé dans une IIFE en mode strict.

## 6. Vérifications réellement effectuées

Harnais : `tests/run-tests.mjs` (Node ≥ 22, sans dépendance npm) pilote Chromium headless via CDP et injecte le userscript dans `tests/fixture.html`, une page qui reproduit le DOM public du lecteur Kahoot (mêmes `data-functional-selector`) avec des questions successives remplacées dynamiquement.

Commande : `node tests/run-tests.mjs` (rapport écrit dans `test-results/latest.txt`).

Dernier résultat : **84 vérifications, 0 échec**, dont :

- **Statique** : syntaxe (`node --check`), bloc de métadonnées bien formé, `@match`/`@grant` attendus, aucun motif interdit dans le code (`eval`, `new Function`, `fetch`, `XHR`, `WebSocket`, `@connect`, `GM_xmlhttpRequest`, `document.cookie`, `innerHTML`, `setInterval`, `.click()`, écouteurs de clic/clavier, `unsafeWindow`).
- **Questions successives** : correspondance exacte, correspondance après normalisation des accents, similarité (« Quelle ville est la capitale de l'Italie ? » → « …capitale de l'Italie ? », score 0,917), question absente, options dupliquées, Vrai/Faux dont les boutons sont permutés, option sans libellé, multi-réponses.
- **Cycle de vie** : ancienne pastille supprimée à chaque changement, aucun doublon après re-rendu des libellés, repose après remplacement complet du DOM, disparition et restauration des styles sur l'écran de lobby, 30 transitions rapides avec bruit DOM permanent → toujours une seule pastille, stabilité sur 12 relevés espacés (≈ 3 s).
- **Rendu** : `position: absolute`, bouton ancré en `relative`, `pointer-events: none`, `aria-hidden="true"`, pastille entièrement contenue dans le bouton et sans débordement horizontal à 390 px, conservée après changement de taille.
- **Intégrité** : compteur de clics du fixture à 0 (aucun clic simulé), aucune exception ni `console.error` pendant les deux scénarios.
- **API Violentmonkey simulée** (scénario 2) : 3 commandes de menu, import JSON valide, banque enregistrée via `GM_setValue`, JSON invalide refusé sans perte de la banque existante, nettoyage de la banque importée, désactivation/réactivation persistée, commande d'état, double injection ignorée.

### Ce qui n'a pas été testé

- **Aucune partie Kahoot réelle** : pas de session hébergée ni de salle de classe disponible ici. Les sélecteurs viennent de l'analyse du bundle public du lecteur, mais leur présence à l'exécution sur une vraie partie n'a pas été observée. En cas de changement côté Kahoot, le script ne trouve simplement plus de question et ne pose aucune pastille (aucune erreur, aucune modification de la page).
- **Violentmonkey réel** : non installé dans le navigateur de test ; les API `GM_getValue`/`GM_setValue`/`GM_registerMenuCommand` ont été simulées avec les mêmes signatures, et le repli `localStorage` a été exercé sans elles.
- **Rendu visuel sur la vraie page Kahoot** (fonds personnalisés, très longs libellés) : non observé ; seule la fixture (4 options et Vrai/Faux, 390 px et bureau) a été mesurée.
- **Rendu visuel de la page de démo** (`index.html`) : seules la mécanique et l'absence de débordement horizontal à 390 px ont été vérifiées par script ; l'aspect esthétique n'a pas été contrôlé à l'œil.

## 7. Limites connues

- La pastille ne peut apparaître que pour une question **présente dans la banque locale** ; une question inédite reste sans indication.
- Le seuil de 0,86 et la marge de 0,04 sont volontairement prudents : deux questions très proches (« …capitale de l'Italie ? » / « …capitale de l'Espagne ? ») ne reçoivent aucune pastille si le texte ne les sépare pas assez. Utilisez des intitulés distincts dans la banque.
- L'import se fait par une boîte `prompt()` : très pratique pour quelques dizaines de questions, peu adapté à un JSON de plusieurs centaines de Ko.
- Aucune interface d'édition de la banque (modification via le stockage Violentmonkey ou réimport).
- Les questions de type « remettre dans l'ordre », « nuage de mots » ou « réponse libre » n'ont pas de bouton `answer-N` : elles sont ignorées sans erreur.
- Le script ne réagit qu'aux changements de DOM ; un changement de seul le texte de la question sans modification de nœud n'existe pas dans le DOM (toute mise à jour Kahoot passe par une mutation).
