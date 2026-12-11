import express from 'express';
import { and, eq, gt, gte, lte, or, sql } from 'drizzle-orm';
import { db } from '../db.js';
import { comptesComptables, ecritures, lignesEcritures } from '../schema.js';
import { buildFinancialStatements } from '../services/financialStatements.js';
import { findLatestActiveOpening } from '../services/bilanApresCloture.js';
import { loadAccountingSettings } from '../services/accountingSettings.js';

const router = express.Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

router.get('/', async (req, res) => {
  const entrepriseId = Number(req.entrepriseId);
  const dateDebut = req.query.dateDebut;
  const dateFin = req.query.dateFin;
  if (!Number.isInteger(entrepriseId) || entrepriseId < 1) {
    return res.status(401).json({ error: 'Entreprise non identifiée.' });
  }
  if (!validDate(dateDebut) || !validDate(dateFin) || dateDebut > dateFin) {
    return res.status(400).json({ error: 'La période doit contenir deux dates valides, dans le bon ordre.' });
  }

  try {
    // Après une clôture, les soldes du bilan repartent de la dernière
    // ouverture à nouveaux ACTIVE (écriture AN-{année}-NNN non
    // contrepassée) : sans cela, les écritures d'avant-clôture ET
    // l'ouverture qui les reprend sont comptées deux fois (bilan 2027
    // = 2 × bilan 2026). Sans ouverture active, comportement inchangé.
    const opening = await findLatestActiveOpening(db, entrepriseId, dateFin);
    const balanceConditions = [
      eq(ecritures.entrepriseId, entrepriseId),
      eq(lignesEcritures.entrepriseId, entrepriseId),
      eq(comptesComptables.entrepriseId, entrepriseId),
      lte(ecritures.dateEcriture, dateFin),
    ];
    if (opening) {
      balanceConditions.push(or(
        eq(ecritures.id, opening.ecritureOuvertureId),
        gt(ecritures.dateEcriture, new Date(opening.dateEcriture)),
      ));
    }

    const balanceRows = await db
      .select({
        numero: comptesComptables.numero,
        nom: comptesComptables.nom,
        debit: sql`COALESCE(SUM(${lignesEcritures.debit}), 0)`,
        credit: sql`COALESCE(SUM(${lignesEcritures.credit}), 0)`,
      })
      .from(lignesEcritures)
      .innerJoin(ecritures, eq(lignesEcritures.ecritureId, ecritures.id))
      .innerJoin(comptesComptables, eq(lignesEcritures.compteComptableId, comptesComptables.id))
      .where(and(...balanceConditions))
      .groupBy(comptesComptables.id, comptesComptables.numero, comptesComptables.nom);

    const incomeRows = await db
      .select({
        numero: comptesComptables.numero,
        nom: comptesComptables.nom,
        debit: sql`COALESCE(SUM(${lignesEcritures.debit}), 0)`,
        credit: sql`COALESCE(SUM(${lignesEcritures.credit}), 0)`,
      })
      .from(lignesEcritures)
      .innerJoin(ecritures, eq(lignesEcritures.ecritureId, ecritures.id))
      .innerJoin(comptesComptables, eq(lignesEcritures.compteComptableId, comptesComptables.id))
      .where(and(
        eq(ecritures.entrepriseId, entrepriseId),
        eq(lignesEcritures.entrepriseId, entrepriseId),
        eq(comptesComptables.entrepriseId, entrepriseId),
        gte(ecritures.dateEcriture, dateDebut),
        lte(ecritures.dateEcriture, dateFin),
        // Pas de filtre de classe ici : un compte de charge/produit
        // configuré hors classes 6/7 doit entrer dans le résultat
        // (filtrage dans buildFinancialStatements).
      ))
      .groupBy(comptesComptables.id, comptesComptables.numero, comptesComptables.nom);

    const entryRows = await db
      .select({
        valide: ecritures.valide,
        debit: sql`COALESCE(SUM(${lignesEcritures.debit}), 0)`,
        credit: sql`COALESCE(SUM(${lignesEcritures.credit}), 0)`,
      })
      .from(ecritures)
      .leftJoin(lignesEcritures, and(
        eq(lignesEcritures.ecritureId, ecritures.id),
        eq(lignesEcritures.entrepriseId, entrepriseId),
      ))
      .where(and(
        eq(ecritures.entrepriseId, entrepriseId),
        gte(ecritures.dateEcriture, dateDebut),
        lte(ecritures.dateEcriture, dateFin),
      ))
      .groupBy(ecritures.id, ecritures.valide);

    const quality = {
      nombreEcritures: entryRows.length,
      ecrituresNonValidees: entryRows.filter((row) => row.valide !== true).length,
      ecrituresNonEquilibrees: entryRows.filter((row) =>
        Math.abs(Number(row.debit) - Number(row.credit)) >= 0.01
      ).length,
    };

    const settings = await loadAccountingSettings(entrepriseId, db);
    return res.json(buildFinancialStatements({
      balanceRows,
      incomeRows,
      dateDebut,
      dateFin,
      quality,
      settings,
    }));
  } catch (error) {
    console.error('Erreur de génération des états financiers:', error.message);
    return res.status(500).json({ error: 'Impossible de générer les états financiers pour le moment.' });
  }
});

export default router;
