-- Eén regel per koppeling. id = SHA-256 van de geheime sleutel; de sleutel zelf bewaren we nooit.
CREATE TABLE IF NOT EXISTS sleutels (
  id TEXT PRIMARY KEY,
  gemaakt INTEGER NOT NULL,          -- Unix-tijd in seconden
  laatst INTEGER,                    -- laatste bericht met standen; NULL = nog nooit iets ontvangen
  via TEXT                           -- "ha", "homey" of "anders": alleen voor de telling
) WITHOUT ROWID;
-- Eén regel per koppeling per dag (UTC). data: zie codeer() in worker.mjs.
CREATE TABLE IF NOT EXISTS dagen (
  id TEXT NOT NULL,
  dag INTEGER NOT NULL,              -- aantal dagen sinds 1 januari 1970
  data TEXT NOT NULL,
  PRIMARY KEY (id, dag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS dagen_dag ON dagen (dag);
-- Wie zijn dagcijfers deelt op /batterijen-van-anderen. Geen rij = niet delen.
CREATE TABLE IF NOT EXISTS delen (
  id TEXT PRIMARY KEY,
  sinds INTEGER NOT NULL,            -- moment van toestemming
  kwh INTEGER NOT NULL,              -- afgeronde grootte
  zon INTEGER NOT NULL,
  stand TEXT,                        -- instelling van de batterij, zie STANDEN in delen.mjs; NULL = niet opgegeven
  tot TEXT,                          -- laatste verwerkte dag
  data TEXT NOT NULL DEFAULT '{}'    -- {"jjjj-mm-dd": [cent bespaard, kWh geladen, kWh ontladen]}
) WITHOUT ROWID;
-- Prijzen per dag, zodat we de bestanden van de site maar één keer hoeven op te halen.
CREATE TABLE IF NOT EXISTS prijsdagen (datum TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID;
-- Het kant-en-klare openbare antwoord: één rij.
CREATE TABLE IF NOT EXISTS overzicht (id INTEGER PRIMARY KEY CHECK (id = 1), tot TEXT NOT NULL, json TEXT NOT NULL);
