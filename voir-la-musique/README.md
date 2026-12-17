# Voir la musique

Un spectacle de lumière en 3D qui joue un morceau, calé sur le tempo et la structure du titre.
Prototype navigateur, sans build ni dépendance.

L'idée centrale : la page **écoute le morceau en entier avant de le jouer**. Elle connaît donc le
tempo, chaque temps, chaque mesure, et où tombent les breaks, les montées et les drops. La lumière
peut alors tomber *sur* le temps et changer de scène *avec* la musique, au lieu de suivre le volume.

## Deux salles

| Salle | Ce qu'on y voit |
|-------|-----------------|
| **Le Dôme** | Une arène dont toute la voûte est un écran LED géant. Des formes géométriques en 3D y défilent, calées sur la mesure ; projecteurs, lasers et flashs complètent l'écran. |
| **Le Tunnel** | Une salle de faisceaux, de portiques LED, de lasers et de stroboscopes. |

On choisit la salle sur la carte d'accueil ou dans les réglages ; le choix est retenu d'une visite à
l'autre. Le même morceau, la même analyse et les mêmes réglages servent aux deux.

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
| **Démo** | « Brume dorée », un morceau original synthétisé dans la page | Oui |
| **Ton fichier** | MP3, M4A, WAV, FLAC que tu possèdes. Le fichier ne quitte pas ton appareil | Oui |
| **En direct** | Le micro, ou le son d'un onglet (Chrome et Edge sur ordinateur) | Non : la page suit la musique à l'oreille |

Les titres téléchargés depuis Apple Music, Spotify ou Deezer sont protégés et ne peuvent pas être
lus comme fichiers. Pour eux, utilise le mode en direct.

### Le mode en direct, pas à pas

Le navigateur n'autorise le micro et la capture d'onglet que sur une page ouverte directement, en
`https`, sur `localhost` ou en `file://`. Dans une page intégrée à une autre, le mode en direct
n'apparaît pas. Pour suivre un morceau joué en streaming :

```bash
git clone -b claude/stoic-fermat-o7aok2 https://github.com/BapteOL1/BapteOL1.git
cd BapteOL1/voir-la-musique
python3 -m http.server 8080
```

Puis, dans Chrome ou Edge : ouvre `http://localhost:8080`, choisis **Capter un onglet**, sélectionne
l'onglet où joue la musique et coche **Partager l'audio de l'onglet**.

## Commandes

- Glisser dans la salle : regarder autour de soi. Double-clic : revenir au centre. Molette : zoom.
- `Espace` lecture / pause · `←` `→` reculer / avancer de 5 s · `F` plein écran · `Échap` fermer un panneau.
- Pastille **BPM** : corriger la grille si la lumière tombe à côté du temps (tempo ÷ 2, × 2,
  décaler de 10 ms, déplacer le premier temps).
- Réglages : salle, intensité, couleurs, stroboscope, mouvement réduit, retard de la lumière (pour
  une enceinte Bluetooth), qualité d'image.

**Flashs lumineux.** Le stroboscope peut gêner les personnes photosensibles. Il se coupe sur la
carte d'accueil et dans les réglages ; il est coupé d'office si le système demande moins
d'animations. Stroboscope coupé, la lumière du Tunnel ne dépasse pas trois flashs par seconde.
« Mouvement réduit » garde des lumières lentes, sans flash, caméra fixe, dans les deux salles.

## Comment c'est fait

Chaque image, trois étapes, dans la salle choisie :

```
horloge audio ─► échantillonneur ─► directeur ─► rendu
                 (état musical)     (état de la salle)   (pixels)
```

| Fichier | Rôle |
|---------|------|
| `src/core.js` | Les contrats partagés : `MusicState`, `RigState`, plan du Tunnel, utilitaires |
| `src/dsp.js` | FFT et outils de traitement du signal |
| `src/analysis-interim.js` | Analyse d'un morceau entier : tempo, grille des temps, mesures, sections, attaques |
| `src/live.js` | Suivi en temps réel d'un signal en direct, avec prédiction du temps |
| `src/demo-track.js` | Le morceau de démonstration, composé et synthétisé avec Web Audio |
| `src/director-interim.js` | Le concepteur lumière du Tunnel : transforme l'état musical en état des projecteurs |
| `src/shaders.js`, `src/renderer.js` | Le rendu du Tunnel en WebGL2 : un seul shader plein écran, géométrie analytique |
| `src/dome-core.js` | Le contrat du Dôme : plan de la salle, état de l'écran et des projecteurs, liste des scènes |
| `src/dome-screen.js` | Les scènes de l'écran : des formes géométriques dessinées dans une carte du dôme |
| `src/dome-director.js` | Le concepteur du Dôme : choisit les scènes, règle leur mouvement et leur lumière sur la musique |
| `src/dome-shaders.js`, `src/dome-renderer.js` | Le rendu du Dôme en WebGL2 : la voûte LED, la salle, les faisceaux |
| `src/app.js` | La page : chargement, horloge, boucle d'images, choix de la salle, interface |

Les fichiers sont des scripts classiques accrochés à l'objet global `LS` : la page fonctionne donc
aussi en `file://`, et Node peut charger les modules de logique pure pour les tests.

La page règle seule la taille de l'image : elle la réduit quand l'appareil ne suit pas, et la
remonte quand il a de la marge.

L'interface reprend le système de design Settle (`01-Brand/settle-brand-tokens.js`). Les couleurs
du spectacle, elles, sont du contenu.

## Tests

```bash
cd voir-la-musique
npm test
```

| Fichier | Ce qu'il vérifie |
|---------|------------------|
| `test/analysis-interim.test.js` | L'analyse, contre de la musique synthétique dont on connaît la vérité : tempo, temps, drops, kicks syncopés, dérive, 192 kHz, échantillon abîmé |
| `test/director-interim.test.js` | Le Tunnel : trois flashs par seconde au plus sans stroboscope, dix au plus avec, le drop, l'intensité |
| `test/resolution.test.js` | Le réglage automatique de la taille de l'image, rejoué contre des modèles de machines |
| `test/shell.test.js` | La page dans Chromium : chargement, lecture, barre de temps, réglages, clavier |
| `test/e2e.test.js` | Le parcours complet dans Chromium, dans les deux salles, sur des images rendues |

Les deux derniers pilotent la page via Playwright et s'ignorent d'eux-mêmes s'il n'est pas installé.

## Limites connues

- L'analyse suppose une mesure à quatre temps et marche le mieux sur de la musique séquencée à tempo
  constant (house, disco, électro). Sur un tempo qui dérive, elle le signale par une confiance basse.
- En dessous de 82 BPM environ, ou au-dessus de 173, le tempo peut sortir doublé ou divisé par deux :
  la pastille **BPM** le corrige en un clic.
- Sur un morceau sans batterie, quelques notes graves passent encore pour des coups de grosse caisse.
- Le mode en direct n'anticipe rien : il réagit et prédit le temps suivant, sans connaître la suite.
- Le morceau décodé reste en mémoire pendant la lecture (environ 20 Mo par minute de musique).
- Vérifié dans Chromium, avec un rendu logiciel. Les performances sur une vraie carte graphique, et
  Safari et Firefox, n'ont pas été mesurés.
