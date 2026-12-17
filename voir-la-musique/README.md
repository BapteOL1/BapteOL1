# Voir la musique

Une salle de lumière en 3D qui joue un morceau : faisceaux, portiques LED, lasers et stroboscopes
calés sur le tempo et la structure du titre. Prototype navigateur, sans build ni dépendance.

L'idée centrale : la page **écoute le morceau en entier avant de le jouer**. Elle connaît donc le
tempo, chaque temps, chaque mesure, et où tombent les breaks, les montées et les drops. La lumière
peut alors tomber *sur* le temps et changer de scène *avec* la musique, au lieu de suivre le volume.

## Lancer

Ouvre `index.html` dans Chrome, Edge, Safari ou Firefox (double-clic). Aucune installation.

Pour servir le dossier en local à la place :

```bash
cd voir-la-musique
python3 -m http.server 8080   # puis http://localhost:8080
```

## Trois façons d'amener la musique

| Mode | Ce que ça fait | Anticipation |
|------|----------------|--------------|
| **Démo** | Un morceau original de French house, synthétisé dans la page | Oui |
| **Ton fichier** | MP3, M4A, WAV, FLAC que tu possèdes. Le fichier ne quitte pas ton appareil | Oui |
| **En direct** | Le micro, ou le son d'un onglet (Chrome et Edge sur ordinateur) | Non : la page suit la musique à l'oreille |

Les titres téléchargés depuis Apple Music, Spotify ou Deezer sont protégés et ne peuvent pas être
lus comme fichiers. Pour eux, utilise le mode en direct.

Le mode en direct n'apparaît que si le navigateur autorise le micro : page ouverte directement
(pas dans un cadre intégré), en `https`, `localhost` ou `file://`.

## Commandes

- Glisser dans la salle : regarder autour de soi. Double-clic : revenir au centre. Molette : zoom.
- `Espace` lecture / pause · `←` `→` reculer / avancer de 5 s · `F` plein écran · `Échap` fermer un panneau.
- Pastille **BPM** : corriger la grille si la lumière tombe à côté du temps (tempo ÷ 2, × 2,
  décaler de 10 ms, déplacer le premier temps).
- Réglages : intensité, couleurs, stroboscope, mouvement réduit, retard de la lumière (pour une
  enceinte Bluetooth), qualité d'image.

**Flashs lumineux.** Le stroboscope peut gêner les personnes photosensibles. Il se coupe sur la
carte d'accueil et dans les réglages ; il est coupé d'office si le système demande moins d'animations.

## Comment c'est fait

Chaque image, trois étapes :

```
horloge audio ─► échantillonneur ─► directeur ─► rendu
                 (état musical)     (état des projecteurs)   (pixels)
```

| Fichier | Rôle |
|---------|------|
| `src/core.js` | Les contrats partagés : `MusicState`, `RigState`, plan de la salle et des projecteurs, utilitaires |
| `src/dsp.js` | FFT et outils de traitement du signal |
| `src/analysis.js` | Analyse d'un morceau entier : tempo, grille des temps, mesures, sections, attaques |
| `src/live.js` | Suivi en temps réel d'un signal en direct, avec prédiction du temps |
| `src/demo-track.js` | Le morceau de démonstration, composé et synthétisé avec Web Audio |
| `src/director.js` | Le concepteur lumière : transforme l'état musical en état des projecteurs |
| `src/shaders.js`, `src/renderer.js` | Le rendu WebGL2 : un seul shader plein écran, géométrie analytique |
| `src/app.js` | La page : chargement, horloge, boucle d'images, interface |

Les fichiers sont des scripts classiques accrochés à l'objet global `LS` : la page fonctionne donc
aussi en `file://`, et Node peut charger les modules de logique pure pour les tests.

L'interface reprend le système de design Settle (`01-Brand/settle-brand-tokens.js`). Les couleurs
du spectacle, elles, sont du contenu.

## Tests

```bash
cd voir-la-musique
npm test
```

Les tests de logique tournent dans Node. Le test de bout en bout (`test/e2e.test.js`) pilote la page
dans Chromium via Playwright et s'ignore de lui-même si Playwright n'est pas installé.

## Limites connues

- L'analyse suppose une mesure à quatre temps et marche le mieux sur de la musique séquencée à tempo
  constant (house, disco, électro). Sur un batteur qui fluctue, elle bascule sur un suivi plus souple
  et moins précis.
- Le mode en direct n'anticipe rien : il réagit et prédit le temps suivant, sans connaître la suite.
- Le morceau décodé reste en mémoire pendant la lecture (environ 20 Mo par minute de musique).
