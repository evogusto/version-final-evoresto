# 🚀 Guide d'installation — MenuAR

## Ce que vous avez reçu
- `server.js` — le cerveau de l'application (backend)
- `public/index.html` — l'interface pour le restaurateur
- `package.json` — la liste des outils nécessaires

---

## Installation en 5 minutes

### 1. Installer Node.js
Téléchargez et installez Node.js sur https://nodejs.org
(choisissez la version "LTS")

### 2. Créer un dossier pour le projet
```
Créez un dossier "menuAR" sur votre bureau
Mettez-y les fichiers : server.js, package.json
Créez un sous-dossier "public" et mettez-y index.html
Créez un sous-dossier "uploads" (vide)
```

### 3. Ouvrir le terminal
- Windows : Clic droit dans le dossier → "Ouvrir dans le terminal"
- Mac : Terminal → cd chemin/vers/menuAR

### 4. Installer les dépendances
```bash
npm install
```

### 5. Démarrer l'application
```bash
npm start
```

### 6. Ouvrir dans le navigateur
```
http://localhost:3000
```

---

## Test rapide
1. Ouvrez http://localhost:3000
2. Entrez le nom d'un plat
3. Uploadez une photo
4. Cliquez "Créer le modèle 3D"
5. Attendez ~2-3 minutes
6. Votre plat apparaît en 3D !

---

## Pour mettre en ligne (Vercel)
1. Créez un compte sur vercel.com
2. Installez Vercel CLI : `npm install -g vercel`
3. Dans le dossier du projet : `vercel`
4. Suivez les instructions

---

## Bucket Cloudflare
Vos modèles sont stockés dans le bucket "testsaas"
URL publique : https://pub-416560e512164a1b8134f72ad8dc644b.r2.dev/

⚠️ Pensez à régénérer vos clés API après les tests !
