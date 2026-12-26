-- Eén regel per koppeling. id = SHA-256 van de geheime sleutel; de sleutel zelf bewaren we nooit.
CREATE TABLE IF NOT EXISTS sleutels (
  id TEXT PRIMARY KEY,
  gemaakt INTEGER NOT NULL,          -- Unix-tijd in seconden
  laatst INTEGER                     -- laatste bericht met standen; NULL = nog nooit iets ontvangen
) WITHOUT ROWID;
-- Eén regel per koppeling per dag (UTC). data: zie codeer() in worker.mjs.
CREATE TABLE IF NOT EXISTS dagen (
  id TEXT NOT NULL,
  dag INTEGER NOT NULL,              -- aantal dagen sinds 1 januari 1970
  data TEXT NOT NULL,
  PRIMARY KEY (id, dag)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS dagen_dag ON dagen (dag);
