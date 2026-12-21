# chartrunner-phoenix: Regeln für Agenten

Stand: 20.12.2026. Lesbarer Auszug der Phoenix-Perps-Integration aus der privaten ChartRunner-App für den Solana-Perps-Hackathon (01.–08.12.2026). Kein eigenständiges Paket: es importiert den Rest der App und baut allein nicht.

Teil von ChartRunner (gamifiziertes Trading auf Solana, app.chartrunner.xyz). Für alles, was die App betrifft, gelten
die Regeln im privaten App-Repo; bei Widerspruch gilt die App.

## Arbeitsweise

- Branch von `main`, PR nach `main`. Nie direkt auf `main` pushen. **Julian** (`ssjjul3`) reviewt und merged.
- Prüfen: Nichts zu bauen. Änderungen am Code gehören in die private App; hier nur den Auszug nachziehen.
- Keinen Test abschalten oder abschwächen, damit CI grün wird. Neue Abhängigkeiten nur nach Rückfrage.
- Dieses Repo ist öffentlich: keine Namen oder Inhalte privater Repos, keine internen Hosts, Projekt-IDs oder App-Pfade hineinschreiben, auch nicht in Commit-Nachrichten.

## Für dieses Repo

- **Quelle ist die private App.** Hier nie Code weiterentwickeln; bei Widerspruch gilt die App.
- Perps heißen Hebel und Liquidation; das gehört in jeden Text.
- Alle Rechte vorbehalten (`README.md`); keine Lizenzdatei hinzufügen ohne Julian.

## Immer

- Ein Agent handelt nie: kein Swap, keine Order, keine Überweisung, keine Signatur mit echtem Geld.
- Schlüssel und `.env`-Werte nie ins Repo, in Logs oder in den Chat. Variablennamen lesen ist in Ordnung, Werte nicht.
- Ein Bericht über Code ist eine Beschreibung, keine Messung. Lieber ein Strich als eine Zahl ohne Quelle.
