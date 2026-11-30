# Tagebuch

Selbst gehostete Tagebuch-Webapp im Stil von Day One – als ein einzelner Docker-Container.

- Einträge mit Markdown-Text, Fotos, Videos, Audio und PDFs (Drag & Drop, Einfügen, Upload)
- Autosave, Tags, Markierungen, mehrere Journale
- Übersichten: Zeitleiste nach Monaten, Kalender mit Fotos, Mediengalerie, „An diesem Tag“, Volltextsuche
- Hell/Dunkel automatisch, funktioniert auch auf dem Handy (zum Homescreen hinzufügbar)
- Datenformat bewusst Day-One-kompatibel (Bilder als `![](dayone-moment://ID)`), damit ein Day-One-Export 1:1 importiert werden kann

## Starten

```bash
cp .env.example .env   # APP_PASSWORD und SESSION_SECRET setzen
docker compose up -d --build
```

Danach läuft die App auf http://localhost:8080.

| Variable           | Bedeutung                                                     |
|--------------------|---------------------------------------------------------------|
| `APP_PASSWORD`     | Login-Passwort. Leer = kein Login (nur lokal sinnvoll!)       |
| `SESSION_SECRET`   | Zufallsstring zum Signieren der Cookies (`openssl rand -hex 32`) |
| `PORT`             | Port auf dem Host (Standard 8080)                             |
| `DEFAULT_TIMEZONE` | Zeitzone für Einträge ohne Angabe (Standard `Europe/Berlin`)  |

Für den Betrieb im Internet einen Reverse-Proxy mit HTTPS davorschalten (Traefik, Caddy, nginx).

## Daten

Alles liegt in `./data`:

- `diary.db` – SQLite-Datenbank (Einträge, Journale, Tags)
- `media/` – Originaldateien der Anhänge
- `cache/` – automatisch erzeugte Vorschaubilder (kann gelöscht werden)

Backup = den Ordner `data` sichern. Auf Linux-Servern muss `data` für UID 1000 beschreibbar sein (`chown -R 1000:1000 data`).

## Technik

Node 24 (Express, eingebautes `node:sqlite`, sharp für Vorschaubilder) und ein Preact-Frontend ohne Build-Schritt.
Alle Bibliotheken und Schriften werden lokal ausgeliefert – keine externen Requests (DSGVO-freundlich).

Tastenkürzel: `N` neuer Eintrag, `/` Suche, im Editor `⌘S` speichern, `⌘B`/`⌘I` fett/kursiv, `Esc` fertig.
