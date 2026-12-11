-- Comptes comptables configurables par entreprise (règle Cap,
-- 11 déc. 2026 : « c'est l'utilisateur qui définit ses codes, le
-- logiciel ne doit pas bloquer les codes, il doit être configurable »).
--
-- comptes_configurables : JSON { clé: numéro de compte } ne contenant
-- que les écarts aux défauts SYSCOHADA (voir
-- src/services/accountingSettings.js). Les entreprises existantes
-- gardent donc exactement leurs comptes actuels.
-- exiger_compte_bancaire / bloquer_decouvert_bancaire : réglages de
-- comportement de trésorerie, défauts = comportement historique
-- (avertissement sans blocage, découvert bancaire autorisé).
ALTER TABLE parametres_comptables
  ADD COLUMN IF NOT EXISTS comptes_configurables JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS exiger_compte_bancaire BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS bloquer_decouvert_bancaire BOOLEAN NOT NULL DEFAULT FALSE;
