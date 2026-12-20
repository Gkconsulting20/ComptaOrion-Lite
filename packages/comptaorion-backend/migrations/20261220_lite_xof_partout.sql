-- Décision Cap (20 déc. 2026) : XOF partout dans Lite.
-- Normalise les anciennes valeurs FCFA/CFA sans changer aucun montant.
-- Idempotent et tolérant aux tables absentes selon l'ancienneté de la base.
DO $$
DECLARE
  item RECORD;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      ('entreprises', 'devise'),
      ('entreprises', 'symbole_devise'),
      ('comptes', 'devise'),
      ('plans_abonnement', 'devise'),
      ('factures_abonnement', 'devise'),
      ('produit_prix', 'devise')
    ) AS columns_to_normalize(table_name, column_name)
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = item.table_name
        AND column_name = item.column_name
    ) THEN
      EXECUTE format(
        'UPDATE %I SET %I = ''XOF'' WHERE upper(trim(%I)) IN (''FCFA'', ''CFA'')',
        item.table_name, item.column_name, item.column_name
      );
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I SET DEFAULT ''XOF''',
        item.table_name, item.column_name
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'plans_abonnement'
      AND column_name = 'description_features'
  ) THEN
    UPDATE plans_abonnement
    SET description_features = replace(description_features, 'FCFA', 'XOF')
    WHERE description_features LIKE '%FCFA%';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'devises'
      AND column_name = 'symbole'
  ) THEN
    UPDATE devises SET symbole = 'XOF' WHERE code = 'XOF';
  END IF;
END $$;
