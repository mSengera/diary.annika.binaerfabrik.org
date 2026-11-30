# Plan: Tagebuch mit KI-Sparringspartner

Stand: 30.11.2026. Reihenfolge = Umsetzungsreihenfolge.

## Grundsätze

- **Die App steuert den Ablauf, nicht der Prompt.** Jeder Schritt (Rückfragen, Verständnisfragen, Schreiben) ist ein eigener Modellaufruf mit eigenem, kurzem Prompt. Rückfragen werden per JSON-Schema erzwungen – das Modell *kann* in diesem Schritt gar keinen Text schreiben.
- **Nichts geht verloren.** Rohtext, Fragen, Antworten, unklare Wörter, jede generierte Fassung, manuelle Änderungen und das „Denken“ des Modells werden gespeichert und sind unter „Entstehung“ einsehbar.
- **KI-Aufgaben laufen auf dem Server.** Handy weglegen ist kein Problem. Live-Fortschritt per Server-Sent Events, Hänger-Erkennung mit automatischem Neustart.
- **iPhone zuerst.** Diktieren über die iOS-Tastatur: Die aktuelle Frage bleibt immer sichtbar, das Antwortfeld passt sich der Tastatur an (`visualViewport`).
- **Lokal.** Alle Modelle laufen auf `ollama.jana.binaerfabrik.org`. Einzige externe Dienste: OpenStreetMap-Kacheln und Nominatim (Ortsnamen), beides freigegeben.

## Modelle (Test vom 30.11.2026 mit echtem Transkript)

| Aufgabe | Modell | Begründung |
|---|---|---|
| Rückfragen + Verständnisfragen | `qwen3.8:27b-q8_0` (ohne Denken) | präziseste Fragen; ~3 min, durch Streaming erscheint die 1. Frage früher. Q4-Variante wird noch getestet |
| Fertiger Text | `qwen3.8:27b-q8_0` (mit Denken) – vorläufig | Text-Test läuft noch, Modell ist einstellbar |
| Bezüge zu früheren Einträgen | `qwen3-embedding:8b` | mehrsprachig, gut für Deutsch |
| schnelle Alternative | `qwen3.6:35b` (12 s) | falls Wartezeit doch stört |

Modelle werden beim Öffnen eines neuen Eintrags bzw. vor dem Schreiben vorgeladen („aufgeweckt“).

## Phase 1 – KI-Sparringspartner ✅

1. Einsprechen wie bisher → Rohtext wird unverändert gespeichert.
2. **Rückfragen** (3–5): Ziele *prüfen, durchdenken, konkretisieren, Position beziehen, Vergangenheit*. Jede Frage nennt die Textstelle; Fragen, deren Zitat im Text nicht vorkommt, werden verworfen (gegen Dazudichten). Ton: ruhig, kein Coaching, keine Deutung.
3. **Bezug zur Vergangenheit:** passende frühere Einträge (Embeddings), „An diesem Tag“ früherer Jahre und die letzten Tage werden mitgegeben. Das Modell soll Muster, Wiederholungen, Widersprüche und „im Kreis drehen“ ansprechen und das Datum nennen. Auch frühere Antworten auf Rückfragen fließen ein.
4. **Unklare Wörter** der Spracherkennung werden zur Bestätigung angezeigt; Korrekturen merkt sich die App dauerhaft.
5. Nach den Antworten: nur noch **Verständnisfragen**, falls nötig (0–3).
6. **Fertiger Text** mit Denkphase, im Stil aus `diary-ai-writing-style` (Ich-Form, geordnete gesprochene Gedanken, Fließtext, kein Fazit, nichts erfinden).
7. „Direkt ausformulieren“ ohne Rückfragen; offene Sitzungen werden nach X Tagen (Einstellung) automatisch abgeschlossen.
8. Live-Anzeige: Phasen, Laufzeit, Fragen erscheinen einzeln, Denken mitlesbar, Text Wort für Wort. Hänger-Erkennung (45 s ohne Token) mit max. 2 Neustarts.
9. Entstehung & Versionen: Rohtext → Fragen/Antworten → Fassungen; ältere Fassung wiederherstellen.
10. Einstellungen: Ollama-URL, Modelle je Aufgabe, Tage bis Auto-Abschluss.

## Phase 2 – Day-One-Import ✅

JSON-Export (ZIP) inkl. Fotos/Videos, Orte, Wetter, Tags, Journale. Dazu Open-WebUI-Chats: Rohdiktate, Rückfragen, Antworten, Nachträge und KI-Fassungen werden den Einträgen zugeordnet (`server/import/run.js`). Eigene Einträge dienen als Stilvorbild (automatisch / immer / nie).

## Phase 3 – Statistik ✅

Tage, Einträge, Wörter, Zeichen, Fotos; aktuelle und längste Serie; Wörter pro Eintrag; Schreibzeiten (Wochentag/Uhrzeit); Aktivitäts-Heatmap pro Jahr; Jahresvergleich; häufigste Tags; Orte/Länder; längste Einträge.

## Phase 4 – Chat mit dem Tagebuch ✅

Gespeicherte Chats (neu, umbenennen, löschen). Die KI durchsucht das ganze Tagebuch und verlinkt Einträge mit Datum. „Eintrag aus diesem Chat erstellen“ → Entwurf zum Bearbeiten, Verbindung zum Chat bleibt gespeichert. Eingabe ebenfalls diktierfreundlich (letzte KI-Nachricht bleibt sichtbar).

## Phase 5 – Orte & Karte ✅

Standort beim Schreiben (Browser), Ortssuche, Pin verschieben, GPS aus Foto-EXIF. Kartenansicht mit gruppierten Pins (Leaflet + OpenStreetMap), Filter nach Journal/Zeitraum. Ortsnamen über Nominatim via Server (mit Cache und eigener Kennung).

## Phase 6 – Woche, Monat, Jahr & Rückblicke ✅

- Ansichten: Woche (Tage nebeneinander), Monat (Wochen mit Kurzfassung), Jahr (12 Monatskacheln).
- Rückblicke mit Rückfragen über den Zeitraum (Veränderungen, rote Fäden, offene Vorsätze, Widersprüche). Umfang wächst mit dem Zeitraum.
- Gestaffelt: Jahr aus Monaten, Monat aus Wochen. Fehlendes wird automatisch ohne Rückfragen erzeugt und als „automatisch“ markiert; später nachholbar.
- Routine: Montag Vorwoche, am 1. Vormonat, Anfang Januar Vorjahr. Karte in der App, Rückfragen werden vorab im Hintergrund vorbereitet. Push-Benachrichtigungen, wenn die App auf dem Home-Bildschirm liegt.
- Umgesetzt: Grenzen (Woche ≥ 3, Monat ≥ 10, Jahr ≥ 30 Einträge; nur Einträge ab 100 Wörtern zählen und fließen ein), Kurzfassungen im Hintergrund, Day-One-Recaps (KW/Monat im Titel) werden ihrem Zeitraum zugeordnet und dienen als Stilvorbild.
- Push-Benachrichtigungen (Web Push, VAPID): Eintrag fertig, Rückfragen bereit, Chat-Antwort – einzeln abschaltbar. iPhone: HTTPS + „Zum Home-Bildschirm“.

