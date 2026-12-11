// Mode démo public — ComptaOrioLite (exercice complet 2025 + clôture, 3 déc. 2026).
//
// Une entreprise démo par visiteur/session : un vrai tenant (JWT +
// RLS + entrepriseIsolation), marqué is_demo, avec une ligne
// saasClients 'actif' créée DANS LA MÊME transaction que l'entreprise
// (sinon getSaasAccess auto-créerait une ligne 'trial' legacy et la
// démo expirerait en 30 jours). Aucun abonnement n'est créé : la garde
// d'essai Lite ne lit que saasClients. Essai 30 j et 2 mois gratuits NE
// s'appliquent PAS à la démo.
//
// Exercice JANVIER–DÉCEMBRE 2025, à dates FIXES, pour un prestataire
// de services fictif de Lomé (« Cabinet Orion Conseil » — tenue de
// comptabilité, déclarations TVA, conseil fiscal). L'exercice 2025 est
// choisi pour pouvoir être CLÔTURÉ (le garde-fou de date bloque la
// clôture de 2026 avant le 31/12/2026) ; le seed clôture 2025
// (executerClotureExercice) et laisse le bilan après clôture
// vérifiable (écriture d'ouverture AN-2026).
//
// Contenu de l'exercice (totaux attendus — voir le script de rejouement
// packages/comptaorion-backend/scripts/replay-demo-2025.mjs) :
// - 4 clients (termes de paiement), 5 fournisseurs (termes de paiement),
//   2 employés (notes de frais) ;
// - 36 factures clients (3/mois) : prestations → factures → encaissements
//   TOUS modes (espèces, virement, mobile_money, chèque ×2 dont 1 déposé,
//   carte_bancaire) ; 1 avoir client ; 1 facture brouillon ;
// - 44 factures fournisseurs (loyer, électricité, télécom × 12,
//   fournitures × 4, honoraires × 4) → décaissements TOUS modes ;
//   1 facture impayée au 31/12 ;
// - 12 notes de frais employés (circuit complet : soumission → 2
//   approbations → remboursement) ;
// - 12 déclarations TVA, toutes PAYÉES par virement
//   (collectée 673 200 − déductible 370 620 = 302 580 à payer) ;
// - 2 rapprochements bancaires (30/06 et 31/12, écart 0) ;
// - 2 écritures OD manuelles (provision 20 000 ; frais bancaires 8 500) ;
// - CLÔTURE 2025 : résultat attendu +1 412 500 FCFA.
// - Ventes HT 3 740 000 ; achats HT 2 059 000.
// - Opérations du JOUR (datées de `now`, régénérées à chaque reset) :
//   2 factures clients payées (mobile_money + espèces), 1 note de
//   frais remboursée, 1 facture fournisseur partiellement payée
//   (loyer 88 500 TTC, acompte espèces 30 000) — pour que le
//   tableau de bord, l'onglet Reçus et le rapport du jour ne soient
//   pas vides. Totaux avec le jour : 38 factures de vente
//   (TTC 4 548 900), 45 factures d'achat (TTC 2 518 120),
//   13 notes de frais remboursées (240 000), 210 écritures ;
//   résultat 2025 inchangé (+1 412 500).
// - Opérations RÉCENTES (démo complète, Cap 11 déc. 2026 — montrer
//   aussi les états non terminés, datées de `now` − 2/3 jours) :
//   1 facture client brouillon (conseil 3 h, TTC 70 800, écriture
//   comme la route de création) et 1 note de frais EN ATTENTE
//   d'approbation (20 000, aucune écriture avant approbation).
//   Totaux en base : 39 factures de vente, 45 factures d'achat,
//   14 notes de frais (13 remboursées + 1 en attente), 210 écritures ;
//   solde clients 318 900, solde fournisseurs 176 500.
//
// Structure suivie : restructuration validée par Cap le 30 nov. 2026
// (6 modules : Aujourd'hui, Client, Fournisseur, Trésorerie, Dépenses,
// Réglages). SERVICES UNIQUEMENT — aucun stock, aucun achat de
// marchandise. Les écritures utilisent les services comptables (helpers
// uniquement), jamais d'INSERT direct dans le grand livre — sauf
// l'ouverture (comme avant) et les OD manuelles.
// Les numéros sont stables par entreprise et par exercice (suffixe
// DEMO-<entrepriseId>) ; le seed est idempotent par construction
// (une entreprise démo n'est seedée qu'une fois, à sa création).
//
// Écarts connus avec les routes de l'application (signalés au parent,
// non corrigés ici — routes de la restructuration, hors périmètre) :
// - POST /factures (achats) + validation ne créent PAS l'écriture
//   d'achat : le seed la crée lui-même (createEcritureFactureAchat).
// - POST /declarations/:id/payer n'écrit PAS de mouvement de
//   trésorerie : le seed en écrit un (banque) pour que le solde
//   bancaire reste cohérent avec le grand livre.
// - UPDATE factures_achat SET ecriture_comptable_id = ... (route de
//   rapprochement) vise une colonne absente du schéma : le seed ne
//   renseigne pas ce lien (l'écriture existe, liée par numeroPiece).
// - le paiement fournisseur par virement de la route écrit la
//   trésorerie directement avec numeroPiece = n° de facture : un
//   paiement en 2 fois sur la même facture verrait sa 2e échéance
//   dédupliquée (le service déduit par numeroPiece) ; le seed
//   utilise une référence unique par paiement.

import crypto from 'node:crypto';
import { eq, and, inArray, asc, gte, lte, isNull, sql } from 'drizzle-orm';
import { db } from '../db.js';
import {
  entreprises, users, saasClients, sessions, auditConnexions,
  clients, produits, devis, devisItems, factures, factureItems, paiements,
  comptesComptables, comptesBancaires, categoriesDepenses, depenses,
  approvalsDepenses, remboursementsEmployes, employes,
  parametresFiscaux, declarationsFiscales, ajustementsTiers,
  fournisseurs, facturesAchat, factureAchatItems, paiementsFournisseurs,
  transactionsTresorerie, rapprochementsBancaires,
  lignesRapprochementBancaire,
} from '../schema.js';
import { hashPassword, generateToken, generateRefreshToken } from '../auth.js';
import { initializeSyscohadaForEnterprise } from './syscohadaService.js';
import {
  createEcritureComptable, createEcritureFactureVente,
  createEcriturePaiementClient, createEcritureDepenseLite,
  createEcritureChargeNoteFraisLite, resolveCompteChargeLite,
  createEcritureFactureAchat, createEcriturePaiementFournisseur,
  createEcriturePaiementImpot,
  creerCacheComptes,
} from './comptabiliteService.js';
import {
  enregistrerEncaissementTresorerie, enregistrerDecaissementTresorerie,
} from './tresorerieService.js';
import { buildChequeDepositLines } from './liteAccountingRules.js';
import {
  normalizeStatementLines, calculateReconciliationBalances,
} from './bankReconciliation.js';
import { executerClotureExercice } from './clotureService.js';
import { checkDemoRateLimit, recordDemoCreation, deleteEnterpriseData } from './trialLifecycle.js';

export const DEMO_EMAIL_DOMAIN = 'demo.comptaorion.com';
const TVA_RATE = 0.18;
// Exercice de la démo : 2025 (clôturable — la clôture de 2026 est
// bloquée par le garde-fou de date jusqu'au 31/12/2026).
const EXERCICE_YEAR = 2025;
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

// Plan de l'exercice (déterminisme : mêmes montants à chaque démo).
const CONSEIL_HEURES = [3, 2, 4, 2, 3, 5, 2, 4, 3, 2, 4, 3]; // P4, par mois
const ELECTRICITE_HT = [34000, 31000, 36000, 33000, 39000, 42000, 45000, 41000, 37000, 35000, 32000, 38000];
const NOTE_FRAIS_MONTANTS = [15000, 25000, 15000, 20000, 15000, 25000, 15000, 20000, 15000, 25000, 15000, 20000];
const MODES_VENTE_A = ['virement', 'virement', 'mobile_money', 'virement', 'carte_bancaire', 'carte_bancaire', 'virement', 'especes', 'mobile_money', 'virement', 'especes', 'carte_bancaire'];
const MODES_VENTE_B = ['especes', 'virement', 'especes', 'mobile_money', 'cheque', 'virement', 'especes', 'carte_bancaire', 'virement', 'especes', 'mobile_money', 'virement'];
const MODES_VENTE_C = ['mobile_money', 'carte_bancaire', 'virement', 'especes', 'mobile_money', 'virement', 'carte_bancaire', 'especes', 'mobile_money', 'cheque', 'virement', 'especes'];

const round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
const isoDate = (d) => d.toISOString().slice(0, 10);
// Date fixe 'YYYY-MM-DD' d'un jour de l'exercice 2025.
const d2025 = (mois, jour) => `${EXERCICE_YEAR}-${String(mois).padStart(2, '0')}-${String(jour).padStart(2, '0')}`;
// Échéance = date + délai en jours (arithmétique calendaire —
// d2025(mois, 5 + 30) donnerait le jour 35, invalide).
const echeance = (mois, jour, delaiJours) => {
  const date = new Date(Date.UTC(EXERCICE_YEAR, mois - 1, jour + delaiJours));
  return date.toISOString().slice(0, 10);
};
const pad2 = (value) => String(value).padStart(2, '0');

// Identifiants globalement uniques, préfixés DEMO-<entrepriseId>-…
// (R1 : jamais CLI-001 / EMP-001 / PRD-001 nus, sinon la 2e démo
// échoue en 23505 sur les unicités globales).
export function buildDemoIdentifiers(entrepriseId) {
  const p = `DEMO-${entrepriseId}`;
  return {
    clientNumber: (n) => `${p}-CLI-${String(n).padStart(3, '0')}`,
    productReference: (n) => `${p}-PRD-${String(n).padStart(3, '0')}`,
    employeeMatricule: `${p}-EMP-01`,
    employeeMatriculeNumber: (n) => `${p}-EMP-${String(n).padStart(2, '0')}`,
    invoiceNumber: (year, n) => `FACT-${year}-${entrepriseId}-${String(n).padStart(4, '0')}`,
    quoteNumber: (year, n) => `DEV-${year}-${entrepriseId}-${String(n).padStart(4, '0')}`,
    supplierNumber: (n) => `${p}-FOU-${String(n).padStart(3, '0')}`,
    purchaseInvoiceNumber: (n) => `FACT-ACH-${EXERCICE_YEAR}-${entrepriseId}-${String(n).padStart(4, '0')}`,
  };
}

async function getCompteExact(entrepriseId, numero, executor, comptesPrecharges) {
  // Comptes préchargés en une seule requête en début de seed (28 nov. 2026,
  // perf démo) : 13 lectures → 1. Sans préchargement, lecture unitaire.
  if (comptesPrecharges) {
    const compte = comptesPrecharges.get(numero);
    if (!compte) throw new Error(`Compte comptable ${numero} introuvable pour l'entreprise démo ${entrepriseId}.`);
    return compte;
  }
  const [compte] = await executor.select().from(comptesComptables).where(and(
    eq(comptesComptables.entrepriseId, entrepriseId),
    eq(comptesComptables.numero, numero),
  )).limit(1);
  if (!compte) throw new Error(`Compte comptable ${numero} introuvable pour l'entreprise démo ${entrepriseId}.`);
  return compte;
}

// Comptes lus directement par le seed (les écritures passent par
// createEcriture* qui résolvent les leurs via le cache par transaction).
const NUMEROS_COMPTES_SEED = ['5121', '57', '52', '101', '709', '443', '411', '4434', '445', '6051', '626', '681', '428', '421', '513'];

function totalsHT(lines) {
  const totalHT = round2(lines.reduce((s, l) => s + l.quantite * l.prixUnitaire * (1 - (l.remise || 0) / 100), 0));
  const totalTVA = round2(totalHT * TVA_RATE);
  return { totalHT, totalTVA, totalTTC: round2(totalHT + totalTVA) };
}

async function createInvoice(tx, ctx, { numero, client, date, echeance, statut, lines, notes }) {
  const { totalHT, totalTVA, totalTTC } = totalsHT(lines);
  const [invoice] = await tx.insert(factures).values({
    entrepriseId: ctx.entrepriseId, numeroFacture: numero, clientId: client.id,
    statut, dateFacture: date, dateEcheance: echeance || null,
    totalHT: totalHT.toFixed(2), totalTVA: totalTVA.toFixed(2), totalTTC: totalTTC.toFixed(2),
    montantPaye: '0', soldeRestant: totalTTC.toFixed(2),
    notes: notes || null, userId: ctx.userId,
  }).returning();
  await tx.insert(factureItems).values(lines.map((l) => ({
    entrepriseId: ctx.entrepriseId, factureId: invoice.id, produitId: l.produitId || null,
    description: l.description, quantite: String(l.quantite), prixUnitaire: Number(l.prixUnitaire).toFixed(2),
    remise: String(l.remise || 0), totalLigne: round2(l.quantite * l.prixUnitaire * (1 - (l.remise || 0) / 100)).toFixed(2),
  })));
  await createEcritureFactureVente({
    entrepriseId: ctx.entrepriseId, numeroFacture: numero, dateFacture: date,
    clientNom: client.nom, clientCompteId: client.compteComptableId || null,
    totalHT, totalTVA, totalTTC, valide: true, executor: tx, cache: ctx.cacheComptes,
  });
  // Solde du client (comptes à recevoir) : +TTC à la création.
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} + ${totalTTC.toFixed(2)}`,
  }).where(eq(clients.id, client.id));
  return { ...invoice, totalHT, totalTVA, totalTTC };
}

async function payInvoice(tx, ctx, invoice, { montant, modePaiement, date, compteBancaireId, reference, numeroCheque = null, banqueCheque = null }) {
  const [payment] = await tx.insert(paiements).values({
    entrepriseId: ctx.entrepriseId, factureId: invoice.id, clientId: invoice.clientId,
    montant: round2(montant).toFixed(2), modePaiement,
    numeroCheque, banqueCheque,
    statutCheque: modePaiement === 'cheque' ? 'a_deposer' : null,
    reference: reference || null,
    datePaiement: date, userId: ctx.userId,
  }).returning();
  const nouveauPaye = round2(Number(invoice.montantPaye || 0) + montant);
  const nouveauSolde = round2(Number(invoice.totalTTC) - nouveauPaye);
  await tx.update(factures).set({
    montantPaye: nouveauPaye.toFixed(2),
    soldeRestant: Math.max(0, nouveauSolde).toFixed(2),
    statut: nouveauSolde <= 0.01 ? 'payee' : 'envoyee',
  }).where(eq(factures.id, invoice.id));
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} - ${round2(montant).toFixed(2)}`,
  }).where(eq(clients.id, invoice.clientId));
  await createEcriturePaiementClient({
    entrepriseId: ctx.entrepriseId, reference: reference || `PAI-${payment.id}`,
    datePaiement: date, clientNom: ctx.clientNomById[invoice.clientId] || 'Client',
    clientCompteId: null, montant, modePaiement, // mode RÉEL (chèque → 513, comme la route)
    compteBancaireId: compteBancaireId || null, executor: tx, cache: ctx.cacheComptes,
  });
  // Chèque : la trésorerie n'est touchée qu'au dépôt (depositCheque).
  if (modePaiement !== 'cheque') {
    await enregistrerEncaissementTresorerie({
      entrepriseId: ctx.entrepriseId, montant, dateTransaction: date,
      reference: reference || `PAI-${payment.id}`, numeroPiece: reference || `PAI-${payment.id}`,
      modePaiement, compteBancaireId: compteBancaireId || null,
      description: `Encaissement facture ${invoice.numeroFacture} (démo)`,
      categorie: 'Vente', tiersNom: ctx.clientNomById[invoice.clientId] || null,
      userId: ctx.userId, executor: tx,
    });
  }
  return payment;
}

// Dépôt d'un chèque client — miroir de POST /cheques-clients/:id/depot :
// statut déposé + mouvement de trésorerie (banque) + écriture D 52 / C 513.
async function depositCheque(tx, ctx, paiement, { dateDepot, compteBancaireId }) {
  const [updated] = await tx.update(paiements).set({
    statutCheque: 'depose',
    dateDepotCheque: dateDepot,
    compteBancaireDepotId: compteBancaireId,
  }).where(eq(paiements.id, paiement.id)).returning();
  await enregistrerEncaissementTresorerie({
    entrepriseId: ctx.entrepriseId, montant: Number(paiement.montant),
    dateTransaction: dateDepot,
    reference: paiement.numeroCheque || `CHQ-${paiement.id}`,
    numeroPiece: paiement.numeroCheque || `CHQ-${paiement.id}`,
    modePaiement: 'cheque', compteBancaireId,
    description: `Dépôt chèque ${paiement.numeroCheque || ''} — ${paiement.banqueCheque || ''} (démo)`,
    categorie: 'Vente', tiersNom: ctx.clientNomById[paiement.clientId] || null,
    userId: ctx.userId, executor: tx,
  });
  const compte513 = await getCompteExact(ctx.entrepriseId, '513', tx, ctx.comptesSeed);
  const compteBanque = ctx.banque.compteComptableId
    ? (await tx.select().from(comptesComptables).where(eq(comptesComptables.id, ctx.banque.compteComptableId)).limit(1))[0]
    : await getCompteExact(ctx.entrepriseId, '52', tx, ctx.comptesSeed);
  await createEcritureComptable({
    entrepriseId: ctx.entrepriseId, journalCode: 'BQ', journalNom: 'Journal de Banque', journalType: 'banque',
    dateEcriture: dateDepot,
    libelle: `Dépôt chèque ${paiement.numeroCheque || ''} — ${paiement.banqueCheque || ''}`,
    numeroPiece: paiement.numeroCheque || `CHQ-${paiement.id}`,
    lignes: buildChequeDepositLines({
      bankAccountId: compteBanque.id,
      chequeAccountId: compte513.id,
      amount: Number(paiement.montant),
      reference: paiement.numeroCheque || `CHQ-${paiement.id}`,
    }),
    valide: true, executor: tx, cache: ctx.cacheComptes,
  });
  return updated;
}

// Facture fournisseur : création (brouillon) puis validation immédiate
// (comme la route PUT /factures/:id/valider : statut + soldeDu), puis
// écriture d'achat (D charge / D 445 / C 401) — la route de validation
// ne la crée pas, le seed la crée pour que la comptabilité soit juste.
async function createSupplierInvoice(tx, ctx, { fournisseur, numero, date, echeance, lines, compteAchatsNumero, notes }) {
  const { totalHT, totalTVA, totalTTC } = totalsHT(lines);
  const [facture] = await tx.insert(facturesAchat).values({
    entrepriseId: ctx.entrepriseId, fournisseurId: fournisseur.id,
    numeroFacture: numero, dateFacture: date, dateEcheance: echeance || null,
    totalHT: totalHT.toFixed(2), totalTVA: totalTVA.toFixed(2), totalTTC: totalTTC.toFixed(2),
    montantPaye: '0', soldeRestant: totalTTC.toFixed(2),
    statut: 'brouillon', notes: notes || null, userId: ctx.userId,
  }).returning();
  await tx.insert(factureAchatItems).values(lines.map((l) => ({
    entrepriseId: ctx.entrepriseId, factureId: facture.id,
    description: l.description, quantite: String(l.quantite),
    prixUnitaire: Number(l.prixUnitaire).toFixed(2), remise: '0',
    totalLigne: round2(l.quantite * l.prixUnitaire).toFixed(2),
  })));
  await tx.update(facturesAchat).set({ statut: 'validee', updatedAt: new Date() }).where(eq(facturesAchat.id, facture.id));
  await tx.update(fournisseurs).set({
    soldeDu: sql`${fournisseurs.soldeDu} + ${totalTTC.toFixed(2)}`,
  }).where(eq(fournisseurs.id, fournisseur.id));
  await createEcritureFactureAchat({
    entrepriseId: ctx.entrepriseId, numeroFacture: numero, dateFacture: date,
    fournisseurNom: fournisseur.raisonSociale,
    fournisseurCompteId: fournisseur.compteComptableId || null,
    totalHT, totalTVA, totalTTC,
    montantPending: 0, ecartPrix: 0,
    compteAchatsNumero, executor: tx, cache: ctx.cacheComptes,
  });
  return { ...facture, totalHT, totalTVA, totalTTC, montantPaye: 0, soldeRestant: totalTTC };
}

// Décaissement fournisseur — miroir de POST /factures/:id/paiement :
// ligne de paiement → facture + solde fournisseur → écriture
// (D 401 / C 57 ou 52) → mouvement de trésorerie (référence UNIQUE
// par paiement : la déduplication du service est sur numeroPiece).
async function paySupplierInvoice(tx, ctx, facture, { montant, modePaiement, date, compteBancaireId, reference }) {
  const [paiement] = await tx.insert(paiementsFournisseurs).values({
    entrepriseId: ctx.entrepriseId, factureId: facture.id, fournisseurId: facture.fournisseurId,
    montant: round2(montant).toFixed(2), escompteMontant: '0',
    modePaiement, reference, datePaiement: date, userId: ctx.userId,
  }).returning();
  const nouveauPaye = round2(Number(facture.montantPaye || 0) + montant);
  const nouveauSolde = round2(Number(facture.totalTTC) - nouveauPaye);
  await tx.update(facturesAchat).set({
    montantPaye: nouveauPaye.toFixed(2),
    soldeRestant: Math.max(0, nouveauSolde).toFixed(2),
    statut: nouveauSolde <= 0.01 ? 'payee' : 'partiellement_payee',
    updatedAt: new Date(),
  }).where(eq(facturesAchat.id, facture.id));
  await tx.update(fournisseurs).set({
    soldeDu: sql`${fournisseurs.soldeDu} - ${round2(montant).toFixed(2)}`,
  }).where(eq(fournisseurs.id, facture.fournisseurId));
  await enregistrerDecaissementTresorerie({
    entrepriseId: ctx.entrepriseId, montant, dateTransaction: date,
    reference, numeroPiece: reference,
    modePaiement, compteBancaireId: compteBancaireId || null,
    description: `Paiement facture ${facture.numeroFacture} (démo)`,
    categorie: 'Fournisseur', tiersNom: ctx.fournisseurNomById[facture.fournisseurId] || null,
    userId: ctx.userId, executor: tx,
  });
  const fournisseur = ctx.fournisseurNomById[facture.fournisseurId]
    ? { raisonSociale: ctx.fournisseurNomById[facture.fournisseurId], compteComptableId: null }
    : null;
  await createEcriturePaiementFournisseur({
    entrepriseId: ctx.entrepriseId, reference,
    datePaiement: date,
    fournisseurNom: fournisseur?.raisonSociale || 'Fournisseur',
    fournisseurCompteId: fournisseur?.compteComptableId || null,
    montant, modePaiement: modePaiement === 'especes' ? 'especes' : 'banque',
    compteBancaireId: compteBancaireId || null, executor: tx,
  });
  return paiement;
}

// Note de frais employé — circuit complet du module Dépenses :
// soumission → 2 approbations (manager, comptable) → charge
// (D 624 / C 421) → remboursement (D 421 / C 57 ou 52) + trésorerie.
async function createExpenseNote(tx, ctx, { employeUserId, categorie, montant, date, description, modeRemboursement, compteBancaireId, reference }) {
  const [note] = await tx.insert(depenses).values({
    entrepriseId: ctx.entrepriseId, employeId: employeUserId, categorieId: categorie.id,
    montant: round2(montant).toFixed(2), dateDepense: date, description,
    statut: 'en_attente', montantApprouve: '0', montantRembourse: '0',
  }).returning();
  for (const etape of ['manager', 'comptable']) {
    const [approval] = await tx.insert(approvalsDepenses).values({
      entrepriseId: ctx.entrepriseId, depenseId: note.id, etape,
      statut: 'en_attente', approbateurId: ctx.userId,
    }).returning();
    await tx.update(approvalsDepenses).set({
      statut: 'approuvée', dateApprobation: new Date(date), approbateurId: ctx.userId,
    }).where(eq(approvalsDepenses.id, approval.id));
  }
  await createEcritureChargeNoteFraisLite({
    entrepriseId: ctx.entrepriseId, depenseId: note.id, dateDepense: date,
    description, montant,
    numeroCompteCharge: resolveCompteChargeLite(categorie.nom, description),
    executor: tx, cache: ctx.cacheComptes,
  });
  await tx.update(depenses).set({ statut: 'approuvée', montantApprouve: round2(montant).toFixed(2) })
    .where(eq(depenses.id, note.id));
  const [remboursement] = await tx.insert(remboursementsEmployes).values({
    entrepriseId: ctx.entrepriseId, depenseId: note.id,
    montantRembourse: round2(montant).toFixed(2),
    dateRemboursement: date, methodePaiement: modeRemboursement, statut: 'complété',
  }).returning();
  await tx.update(depenses).set({ montantRembourse: round2(montant).toFixed(2), statut: 'remboursée' })
    .where(eq(depenses.id, note.id));
  const compte421 = await getCompteExact(ctx.entrepriseId, '421', tx, ctx.comptesSeed);
  const compteTresorerie = modeRemboursement === 'especes'
    ? await getCompteExact(ctx.entrepriseId, '57', tx, ctx.comptesSeed)
    : await getCompteExact(ctx.entrepriseId, '52', tx, ctx.comptesSeed);
  await createEcritureComptable({
    entrepriseId: ctx.entrepriseId,
    journalCode: modeRemboursement === 'especes' ? 'CA' : 'BQ',
    journalNom: modeRemboursement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque',
    journalType: modeRemboursement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: date,
    libelle: `Remboursement note de frais - ${description}`,
    numeroPiece: reference,
    lignes: [
      { compteComptableId: compte421.id, debit: montant, credit: 0, libelle: description },
      { compteComptableId: compteTresorerie.id, debit: 0, credit: montant, libelle: 'Remboursement note de frais' },
    ],
    valide: true, executor: tx, cache: ctx.cacheComptes,
  });
  await enregistrerDecaissementTresorerie({
    entrepriseId: ctx.entrepriseId, montant, dateTransaction: date,
    reference, numeroPiece: reference,
    modePaiement: modeRemboursement, compteBancaireId: compteBancaireId || null,
    description: `Remboursement note de frais - ${description} (démo)`,
    categorie: 'Remboursement dépense', tiersNom: 'Employé',
    userId: ctx.userId, executor: tx,
  });
  return { note, remboursement };
}

// Déclaration TVA mensuelle payée par virement — miroir de
// POST /declarations/:id/payer + mouvement de trésorerie (la route
// n'en écrit pas ; le seed en écrit un pour que le solde bancaire
// reste cohérent avec le grand livre).
async function createMonthlyTvaDeclaration(tx, ctx, { periode, dateDeclaration, datePaiement, montant, reference }) {
  await tx.insert(declarationsFiscales).values({
    entrepriseId: ctx.entrepriseId, type: 'tva', periode, montant: montant.toFixed(2),
    statut: 'payée', numeroDeclaration: `TVA-${periode}-${ctx.entrepriseId}`,
    // dateSoumission / datePaiement sont des TIMESTAMP : il faut des
    // objets Date (une chaîne 'YYYY-MM-DD' fait échouer drizzle avec
    // « value.toISOString is not a function » — 500 en production).
    dateDeclaration, dateSoumission: dateDeclaration,
    datePaiement, referencePaiement: reference,
    reponseAdministration: JSON.stringify({ success: true, message: 'Déclaration simulée acceptée', administration: 'OTR', pays: 'Togo' }),
    notes: 'Déclaration TVA mensuelle — exercice de démonstration 2025.',
  });
  await createEcriturePaiementImpot({
    entrepriseId: ctx.entrepriseId, reference,
    datePaiement: isoDate(datePaiement),
    typeImpot: 'tva', montant, periode, modePaiement: 'virement',
    executor: tx, cache: ctx.cacheComptes,
  });
  await enregistrerDecaissementTresorerie({
    entrepriseId: ctx.entrepriseId, montant, dateTransaction: isoDate(datePaiement),
    reference, numeroPiece: reference,
    modePaiement: 'virement', compteBancaireId: ctx.banque.id,
    description: `Paiement TVA ${periode} (démo)`, categorie: 'Impôts et taxes',
    tiersNom: 'Direction Générale des Impôts',
    userId: ctx.userId, executor: tx,
  });
}

// Rapprochement bancaire sur le compte banque : toutes les écritures
// de trésorerie de la période sont rapprochées 1:1 (le relevé de la
// démo est supposé exact) — écart 0 attendu.
async function createReconciliation(tx, ctx, { dateDebut, dateFin, dateRapprochement, notes }) {
  const lignesPeriode = await tx.select().from(transactionsTresorerie).where(and(
    eq(transactionsTresorerie.entrepriseId, ctx.entrepriseId),
    eq(transactionsTresorerie.compteBancaireId, ctx.banque.id),
    gte(transactionsTresorerie.dateTransaction, dateDebut),
    lte(transactionsTresorerie.dateTransaction, dateFin),
    isNull(transactionsTresorerie.rapprochementId),
  )).orderBy(asc(transactionsTresorerie.dateTransaction), asc(transactionsTresorerie.id));
  const toutesJusquAFin = await tx.select().from(transactionsTresorerie).where(and(
    eq(transactionsTresorerie.entrepriseId, ctx.entrepriseId),
    eq(transactionsTresorerie.compteBancaireId, ctx.banque.id),
    lte(transactionsTresorerie.dateTransaction, dateFin),
  ));
  const soldeReleve = round2(
    Number(ctx.banque.soldeInitial)
    + toutesJusquAFin.reduce((total, ligne) => total + (ligne.type === 'encaissement' ? Number(ligne.montant) : -Number(ligne.montant)), 0),
  );
  const lignesReleve = normalizeStatementLines(
    lignesPeriode.map((ligne) => ({
      date: String(ligne.dateTransaction).slice(0, 10),
      description: ligne.description || ligne.tiersNom || '',
      reference: ligne.numeroPiece || null,
      amount: Number(ligne.montant) * (ligne.type === 'decaissement' ? -1 : 1),
      transactionId: ligne.id,
    })),
    { dateDebut, dateFin },
  );
  const balances = await calculateReconciliationBalances({
    openingBalance: Number(ctx.banque.soldeInitial),
    statementBalance: soldeReleve,
    transactions: toutesJusquAFin,
    selectedTransactionIds: lignesPeriode.map((ligne) => ligne.id),
  });
  const [rapprochement] = await tx.insert(rapprochementsBancaires).values({
    entrepriseId: ctx.entrepriseId, compteBancaireId: ctx.banque.id,
    dateRapprochement, dateDebut, dateFin,
    soldeReleve: soldeReleve.toFixed(2),
    soldeComptable: balances.bookBalance.toFixed(2),
    ecart: balances.difference.toFixed(2),
    statut: 'termine',
    notes: notes || null, userId: ctx.userId,
  }).returning();
  for (const ligne of lignesReleve) {
    await tx.insert(lignesRapprochementBancaire).values({
      entrepriseId: ctx.entrepriseId, rapprochementId: rapprochement.id,
      transactionId: ligne.transactionId, numeroLigne: ligne.lineNumber,
      dateOperation: ligne.date, description: ligne.description,
      reference: ligne.reference, montant: Number(ligne.amount).toFixed(2),
    });
    await tx.update(transactionsTresorerie).set({
      rapproche: true, rapprochementId: rapprochement.id,
    }).where(eq(transactionsTresorerie.id, ligne.transactionId));
  }
  return { rapprochement, lignes: lignesReleve.length, ecart: balances.difference };
}

// ---------------------------------------------------------------------------
// Seed métier de la démo (dans la transaction fournie).
// ---------------------------------------------------------------------------
export async function seedDemoEnterprise(entrepriseId, userId, tx, { token, refreshToken, ipAddress, userAgent, now = new Date() } = {}) {
  const ids = buildDemoIdentifiers(entrepriseId);
  // Cache explicite des comptes / journaux / paramètres pour toute la
  // transaction du seed (perf démo, 28 nov. 2026) : sans lui, les mêmes
  // comptes sont relus des dizaines de fois (312 requêtes au total).
  const ctx = {
    entrepriseId, userId, clientNomById: {}, fournisseurNomById: {},
    cacheComptes: creerCacheComptes(), comptesSeed: null,
    banque: null, caisse: null, tmoney: null,
  };
  const summary = {
    exercice: EXERCICE_YEAR,
    ventesHT: 0, ventesTVA: 0, ventesTTC: 0, facturesVente: 0,
    encaissements: 0, avoirHT: 0, avoirTTC: 0,
    achatsHT: 0, achatsTVA: 0, achatsTTC: 0, facturesAchat: 0,
    decaissementsFournisseurs: 0,
    notesFrais: 0, notesFraisMontant: 0,
    tvaCollectee: 0, tvaDeductible: 0, tvaPayee: 0, declarationsTva: 0,
    chequesRecus: 0, chequesDeposes: 0,
    rapprochements: [],
    cloture: null,
    // Opérations du jour (datées de `now`, régénérées à chaque reset).
    jour: { date: null, factures: 0, ventesTTC: 0, encaissements: 0, depenses: 0, depensesMontant: 0, facturesAchat: 0, achatsTTC: 0, decaissementsFournisseurs: 0 },
    // Opérations récentes (états non terminés, Cap 11 déc. 2026).
    recents: { factureBrouillonTTC: 0, noteFraisEnAttente: 0 },
  };

  // Comptes du seed préchargés en UNE requête (perf démo, 28 nov. 2026).
  const lignesComptesSeed = await tx.select().from(comptesComptables).where(and(
    eq(comptesComptables.entrepriseId, entrepriseId),
    inArray(comptesComptables.numero, NUMEROS_COMPTES_SEED),
  ));
  ctx.comptesSeed = new Map(lignesComptesSeed.map((c) => [c.numero, c]));
  const getCompte = (numero) => getCompteExact(entrepriseId, numero, tx, ctx.comptesSeed);

  // Comptes de trésorerie (soldes gérés par les mouvements ci-dessous).
  const compte5121 = await getCompte('5121');
  const compte57 = await getCompte('57');
  const [banque] = await tx.insert(comptesBancaires).values({
    entrepriseId, nomCompte: 'Banque principale — Démo', banque: 'Banque Atlantique (démo)',
    type: 'banque', compteComptableId: compte5121.id,
    soldeInitial: '200000', soldeActuel: '200000', actif: true,
  }).returning();
  const [caisse] = await tx.insert(comptesBancaires).values({
    entrepriseId, nomCompte: 'Caisse', banque: 'Caisse', type: 'caisse',
    compteComptableId: compte57.id,
    soldeInitial: '0', soldeActuel: '0', actif: true,
  }).returning();
  const [tmoney] = await tx.insert(comptesBancaires).values({
    entrepriseId, nomCompte: 'TMoney — Démo', banque: 'Togocom (démo)',
    type: 'mobile money', compteComptableId: null,
    soldeInitial: '0', soldeActuel: '0', actif: true,
  }).returning();
  ctx.banque = banque; ctx.caisse = caisse; ctx.tmoney = tmoney;

  // Capital initial : D 52 / C 101, 200 000 (01/01/2025).
  const compte52 = await getCompte('52');
  const compte101 = await getCompte('101');
  await createEcritureComptable({
    entrepriseId, journalCode: 'AN', journalNom: 'Journal à Nouveaux', journalType: 'od',
    dateEcriture: d2025(1, 1), libelle: 'Capital initial — ouverture (démo)',
    numeroPiece: 'OUVERTURE-DEMO-2025',
    lignes: [
      { compteComptableId: compte52.id, debit: 200000, credit: 0, libelle: 'Capital initial — banque' },
      { compteComptableId: compte101.id, debit: 0, credit: 200000, libelle: 'Capital social — ouverture' },
    ],
    valide: true, executor: tx, cache: ctx.cacheComptes,
  });

  // Paramètres fiscaux (connexion OTR simulée active : la démo peut
  // déposer sa déclaration TVA du mois en cours via la route).
  await tx.insert(parametresFiscaux).values({
    entrepriseId, pays: 'togo', administrationNom: 'OTR',
    centreImpots: 'Lomé (démo)', regimeImposition: 'reel-simplifie',
    connexionActive: true, actif: true,
  });

  // 4 prestations de services — UN seul INSERT multi-lignes (perf démo,
  // 28 nov. 2026). Correspondance par référence unique, jamais par ordre.
  const prestationsData = [
    { nom: 'Tenue de comptabilité mensuelle', prix: 75000, unite: 'mois' },
    { nom: 'Établissement des états financiers', prix: 150000, unite: 'forfait' },
    { nom: 'Déclaration TVA mensuelle', prix: 25000, unite: 'mois' },
    { nom: 'Conseil fiscal — heure', prix: 20000, unite: 'heure' },
  ];
  const prestationsLignes = await tx.insert(produits).values(prestationsData.map((p, i) => ({
    entrepriseId, reference: ids.productReference(i + 1), nom: p.nom,
    description: `${p.nom} (démo)`, uniteMesure: p.unite,
    prixVente: String(p.prix), prixAchat: '0', quantite: '0', actif: true,
  }))).returning();
  const prestationsParReference = new Map(prestationsLignes.map((r) => [r.reference, r]));
  const prestations = prestationsData.map((_, i) => prestationsParReference.get(ids.productReference(i + 1)));
  const [P1, P2, P3, P4] = prestations;

  // 4 clients fictifs togolais (termes de paiement) — UN seul INSERT.
  const clientsData = [
    { nom: 'Coopérative Agri-Sud — Kpalimé (démo)', tel: '+228 90 11 22 33', ville: 'Kpalimé', email: 'contact.agrisud@demo.invalid', delaiPaiement: 30 },
    { nom: 'Ferme des Plateaux — Atakpamé (démo)', tel: '+228 90 22 33 44', ville: 'Atakpamé', email: 'ferme.plateaux@demo.invalid', delaiPaiement: 30 },
    { nom: 'Établissements Améyo — Lomé (démo)', tel: '+228 90 33 44 55', ville: 'Lomé', email: 'ameyo.ets@demo.invalid', delaiPaiement: 15 },
    { nom: 'Quincaillerie Moderne — Sokodé (démo)', tel: '+228 90 44 55 66', ville: 'Sokodé', email: 'quincaillerie.moderne@demo.invalid', delaiPaiement: 30 },
  ];
  const clientsLignes = await tx.insert(clients).values(clientsData.map((c, i) => ({
    entrepriseId, numeroClient: ids.clientNumber(i + 1), nom: c.nom,
    type: 'entreprise', email: c.email, telephone: c.tel,
    adresse: `${c.ville}, Togo (démo)`, ville: c.ville, pays: 'Togo',
    delaiPaiement: c.delaiPaiement, soldeDu: '0',
  }))).returning();
  const clientsParNumero = new Map(clientsLignes.map((r) => [r.numeroClient, r]));
  const clientsRows = clientsData.map((_, i) => clientsParNumero.get(ids.clientNumber(i + 1)));
  for (const row of clientsRows) ctx.clientNomById[row.id] = row.nom;
  const [C1, C2, C3, C4] = clientsRows;

  // 5 fournisseurs (termes de paiement, compte de charge) — UN seul INSERT.
  const fournisseursData = [
    { raisonSociale: 'Groupe Immobilier Lomé SARL (démo)', adresse: 'Lomé, Togo (démo)', tel: '+228 22 21 10 10', delaiPaiement: 30, compteAchatsNumero: '613' },
    { raisonSociale: 'Compagnie Énergie Électrique du Togo (démo)', adresse: 'Lomé, Togo (démo)', tel: '+228 22 21 20 20', delaiPaiement: 15, compteAchatsNumero: '6051' },
    { raisonSociale: 'Togocom SA (démo)', adresse: 'Lomé, Togo (démo)', tel: '+228 22 21 30 30', delaiPaiement: 15, compteAchatsNumero: '625' },
    { raisonSociale: 'Papeterie Moderne (démo)', adresse: 'Lomé, Togo (démo)', tel: '+228 22 21 40 40', delaiPaiement: 30, compteAchatsNumero: '6053' },
    { raisonSociale: 'Cabinet Koffi & Associés (démo)', adresse: 'Lomé, Togo (démo)', tel: '+228 22 21 50 50', delaiPaiement: 30, compteAchatsNumero: '6226' },
  ];
  const fournisseursLignes = await tx.insert(fournisseurs).values(fournisseursData.map((f, i) => ({
    entrepriseId, numeroFournisseur: ids.supplierNumber(i + 1),
    raisonSociale: f.raisonSociale, telephone: f.tel, adresse: f.adresse,
    delaiPaiement: f.delaiPaiement, soldeDu: '0',
  }))).returning();
  const fournisseursParNumero = new Map(fournisseursLignes.map((r) => [r.numeroFournisseur, r]));
  const fournisseursRows = fournisseursData.map((f, i) => ({
    ...fournisseursParNumero.get(ids.supplierNumber(i + 1)),
    compteAchatsNumero: f.compteAchatsNumero,
  }));
  for (const row of fournisseursRows) ctx.fournisseurNomById[row.id] = row.raisonSociale;
  const [F_Loyer, F_Elec, F_Telecom, F_Fournitures, F_Honoraires] = fournisseursRows;

  // 2 employés — Aya liée à l'utilisateur démo (annuaire) ; Kofi a son
  // propre utilisateur (les notes de frais sont rattachées à un user).
  // L'utilisateur Kofi est créé à la première semence, RÉUTILISÉ au
  // reset (le wipe le conserve : un INSERT échouerait en unicité).
  const kofiEmail = `demo-${entrepriseId}-kofi@${DEMO_EMAIL_DOMAIN}`;
  let [kofiUser] = await tx.select().from(users)
    .where(and(eq(users.entrepriseId, entrepriseId), eq(users.email, kofiEmail))).limit(1);
  if (!kofiUser) {
    [kofiUser] = await tx.insert(users).values({
      entrepriseId, username: `demo_${entrepriseId}_kofi`,
      email: kofiEmail,
      passwordHash: await hashPassword(crypto.randomBytes(32).toString('hex')),
      nom: 'Mensah', prenom: 'Kofi', role: 'employee', actif: true,
    }).returning();
  }
  const [employeAya] = await tx.insert(employes).values({
    entrepriseId, userId, matricule: ids.employeeMatricule,
    nom: 'Kouassi', prenom: 'Aya', telephone: '+228 90 11 22 33',
    email: 'aya.kouassi@demo.invalid', poste: 'Comptable (démo)',
    departement: 'Comptabilité', typeContrat: 'CDI', dateEmbauche: d2025(1, 6),
  }).returning();
  const [employeKofi] = await tx.insert(employes).values({
    entrepriseId, userId: kofiUser.id, matricule: ids.employeeMatriculeNumber(2),
    nom: 'Mensah', prenom: 'Kofi', telephone: '+228 90 22 33 44',
    email: 'kofi.mensah@demo.invalid', poste: 'Assistant commercial (démo)',
    departement: 'Commercial', typeContrat: 'CDI', dateEmbauche: d2025(2, 3),
  }).returning();

  // Catégories de dépenses (employés) — UN seul INSERT multi-lignes.
  const categoriesData = ['Transport', 'Mission'];
  const categoriesLignes = await tx.insert(categoriesDepenses).values(categoriesData.map((nom) => ({
    entrepriseId, nom, description: `Catégorie ${nom} (démo)`,
  }))).returning();
  const categories = {};
  for (const row of categoriesLignes) categories[row.nom] = row;

  // 2 devis : 1 brouillon (janv.), 1 accepté → facturé (fév., facture A).
  async function createDevis(numero, client, date, statut, lines, notes) {
    const { totalHT, totalTVA, totalTTC } = totalsHT(lines);
    const [row] = await tx.insert(devis).values({
      entrepriseId, numeroDevis: numero, clientId: client.id, statut,
      dateDevis: date, dateExpiration: isoDate(new Date(`${date}T00:00:00.000Z`)),
      totalHT: totalHT.toFixed(2), totalTVA: totalTVA.toFixed(2), totalTTC: totalTTC.toFixed(2),
      notes: notes || null, userId,
    }).returning();
    await tx.insert(devisItems).values(lines.map((l) => ({
      entrepriseId, devisId: row.id, produitId: l.produitId || null, description: l.description,
      quantite: String(l.quantite), prixUnitaire: Number(l.prixUnitaire).toFixed(2),
      remise: String(l.remise || 0),
      totalLigne: round2(l.quantite * l.prixUnitaire * (1 - (l.remise || 0) / 100)).toFixed(2),
    })));
    return row;
  }
  await createDevis(ids.quoteNumber(EXERCICE_YEAR, 1), C1, d2025(1, 8), 'brouillon', [
    { produitId: P1.id, description: P1.nom, quantite: 1, prixUnitaire: 75000 },
    { produitId: P3.id, description: P3.nom, quantite: 1, prixUnitaire: 25000 },
  ], 'Devis en attente de validation (démo).');
  const devisAccepte = await createDevis(ids.quoteNumber(EXERCICE_YEAR, 2), C3, d2025(2, 3), 'acceptee', [
    { produitId: P1.id, description: P1.nom, quantite: 1, prixUnitaire: 75000 },
    { produitId: P3.id, description: P3.nom, quantite: 1, prixUnitaire: 25000 },
  ], 'Devis accepté puis facturé (démo).');

  // Cycle mensuel janvier–décembre 2025.
  let numeroFactureVente = 0;
  let numeroFactureAchat = 0;
  let numeroPaiementFournisseur = 0;
  let numeroNoteFrais = 0;
  const numerosFacturesVente = [];
  const compteBancairePourMode = (mode) => {
    if (mode === 'mobile_money') return tmoney.id;
    if (mode === 'virement' || mode === 'carte_bancaire') return banque.id;
    return null; // espèces → caisse (service) ; chèque → pas de trésorerie avant dépôt
  };
  const tvaMois = [];
  let factureMarsB = null;
  let paiementChequeMai = null;
  let paiementChequeOct = null;

  for (const mois of MONTHS) {
    let tvaCollecteeMois = 0;
    let tvaDeductibleMois = 0;

    // --- Ventes : A (jour 5 : tenue + TVA), B (jour 15 : états financiers),
    // --- C (jour 20 : conseil, heures variables).
    const factureA = await createInvoice(tx, ctx, {
      numero: ids.invoiceNumber(EXERCICE_YEAR, ++numeroFactureVente),
      client: clientsRows[(mois - 1) % 4], date: d2025(mois, 5),
      echeance: echeance(mois, 5, clientsRows[(mois - 1) % 4].delaiPaiement),
      statut: 'envoyee',
      lines: [
        { produitId: P1.id, description: P1.nom, quantite: 1, prixUnitaire: 75000 },
        { produitId: P3.id, description: P3.nom, quantite: 1, prixUnitaire: 25000 },
      ],
      notes: mois === 2 ? `Devis ${devisAccepte.numeroDevis} accepté puis facturé (démo).` : null,
    });
    const factureB = await createInvoice(tx, ctx, {
      numero: ids.invoiceNumber(EXERCICE_YEAR, ++numeroFactureVente),
      client: clientsRows[mois % 4], date: d2025(mois, 15),
      echeance: echeance(mois, 15, clientsRows[mois % 4].delaiPaiement),
      statut: 'envoyee',
      lines: [{ produitId: P2.id, description: P2.nom, quantite: 1, prixUnitaire: 150000 }],
    });
    const heuresConseil = CONSEIL_HEURES[mois - 1];
    const factureC = await createInvoice(tx, ctx, {
      numero: ids.invoiceNumber(EXERCICE_YEAR, ++numeroFactureVente),
      client: clientsRows[(mois + 1) % 4], date: d2025(mois, 20),
      echeance: echeance(mois, 20, clientsRows[(mois + 1) % 4].delaiPaiement),
      statut: 'envoyee',
      lines: [{ produitId: P4.id, description: P4.nom, quantite: heuresConseil, prixUnitaire: 20000 }],
    });
    if (mois === 3) factureMarsB = factureB;
    for (const facture of [factureA, factureB, factureC]) {
      numerosFacturesVente.push(facture.numeroFacture);
      summary.facturesVente += 1;
      summary.ventesHT = round2(summary.ventesHT + facture.totalHT);
      summary.ventesTVA = round2(summary.ventesTVA + facture.totalTVA);
      summary.ventesTTC = round2(summary.ventesTTC + facture.totalTTC);
      tvaCollecteeMois = round2(tvaCollecteeMois + facture.totalTVA);
    }

    // --- Encaissements clients.
    const encaissementsMois = [
      { facture: factureA, mode: MODES_VENTE_A[mois - 1], jour: 12 },
      { facture: factureB, mode: MODES_VENTE_B[mois - 1], jour: 22 },
      { facture: factureC, mode: MODES_VENTE_C[mois - 1], jour: 27 },
    ];
    for (const { facture, mode, jour } of encaissementsMois) {
      const estA = facture === factureA;
      const estB = facture === factureB;
      const estC = facture === factureC;
      // Décembre : la facture A (due en janvier) et la facture C restent
      // impayées au 31/12 — le compte client n'est pas à zéro, c'est voulu.
      if (mois === 12 && (estA || estC)) continue;
      // Novembre : la facture B n'est payée que partiellement (100 000
      // en décembre, mobile_money) — le reste reste dû au 31/12.
      if (mois === 11 && estB) continue;
      // Janvier : la facture B est payée en 2 fois (100 000 virement
      // jour 20 + solde espèces jour 25).
      if (mois === 1 && estB) {
        await payInvoice(tx, ctx, facture, {
          montant: 100000, modePaiement: 'virement', date: d2025(1, 20),
          compteBancaireId: banque.id, reference: `VIR-${facture.numeroFacture}-1`,
        });
        summary.encaissements = round2(summary.encaissements + 100000);
        await payInvoice(tx, ctx, { ...facture, montantPaye: 100000, soldeRestant: 77000 }, {
          montant: 77000, modePaiement: 'especes', date: d2025(1, 25),
          reference: `ESP-${facture.numeroFacture}-2`,
        });
        summary.encaissements = round2(summary.encaissements + 77000);
        continue;
      }
      const paiement = await payInvoice(tx, ctx, facture, {
        montant: facture.totalTTC, modePaiement: mode, date: d2025(mois, jour),
        compteBancaireId: compteBancairePourMode(mode),
        numeroCheque: mode === 'cheque' ? `CHQ-2025-${mois === 5 ? '001' : '002'}` : null,
        banqueCheque: mode === 'cheque' ? 'Banque Atlantique' : null,
        reference: `${mode.toUpperCase()}-${facture.numeroFacture}`,
      });
      summary.encaissements = round2(summary.encaissements + facture.totalTTC);
      if (mode === 'cheque') {
        summary.chequesRecus += 1;
        if (mois === 5) paiementChequeMai = paiement;
        if (mois === 10) paiementChequeOct = paiement;
      }
    }
    // Novembre B : acompte de 100 000 en décembre (mobile_money).
    if (mois === 11) {
      await payInvoice(tx, ctx, factureB, {
        montant: 100000, modePaiement: 'mobile_money', date: d2025(12, 10),
        compteBancaireId: tmoney.id, reference: `TM-${factureB.numeroFacture}-ACOMPTE`,
      });
      summary.encaissements = round2(summary.encaissements + 100000);
    }

    // --- Fournisseurs : loyer (jour 1), électricité (jour 8),
    // --- télécom (jour 10), fournitures (mars/juin/sept./nov.),
    // --- honoraires (mars/juin/sept./déc. — déc. impayée au 31/12).
    const facturesAchatMois = [];
    const loyer = await createSupplierInvoice(tx, ctx, {
      fournisseur: F_Loyer, numero: ids.purchaseInvoiceNumber(++numeroFactureAchat),
      date: d2025(mois, 1), echeance: d2025(mois, 5),
      lines: [{ description: `Loyer bureau — ${pad2(mois)}/${EXERCICE_YEAR}`, quantite: 1, prixUnitaire: 75000 }],
      compteAchatsNumero: '613',
    });
    facturesAchatMois.push({ facture: loyer, mode: 'virement', jour: 5, compteBancaireId: banque.id });
    const elec = await createSupplierInvoice(tx, ctx, {
      fournisseur: F_Elec, numero: ids.purchaseInvoiceNumber(++numeroFactureAchat),
      date: d2025(mois, 8), echeance: d2025(mois, 15),
      lines: [{ description: `Électricité — ${pad2(mois)}/${EXERCICE_YEAR}`, quantite: 1, prixUnitaire: ELECTRICITE_HT[mois - 1] }],
      compteAchatsNumero: '6051',
    });
    const elecEspeces = mois === 2 || mois === 8;
    facturesAchatMois.push({ facture: elec, mode: elecEspeces ? 'especes' : 'virement', jour: 15, compteBancaireId: elecEspeces ? null : banque.id });
    const telecom = await createSupplierInvoice(tx, ctx, {
      fournisseur: F_Telecom, numero: ids.purchaseInvoiceNumber(++numeroFactureAchat),
      date: d2025(mois, 10), echeance: d2025(mois, 18),
      lines: [{ description: `Internet et téléphonie — ${pad2(mois)}/${EXERCICE_YEAR}`, quantite: 1, prixUnitaire: 15000 }],
      compteAchatsNumero: '625',
    });
    facturesAchatMois.push({ facture: telecom, mode: 'mobile_money', jour: 18, compteBancaireId: tmoney.id });
    if (mois === 3 || mois === 6 || mois === 9 || mois === 11) {
      const montantFournitures = { 3: 32000, 6: 28000, 9: 41000, 11: 35000 }[mois];
      const fournitures = await createSupplierInvoice(tx, ctx, {
        fournisseur: F_Fournitures, numero: ids.purchaseInvoiceNumber(++numeroFactureAchat),
        date: d2025(mois, 12), echeance: d2025(mois, 20),
        lines: [{ description: `Fournitures de bureau — ${pad2(mois)}/${EXERCICE_YEAR}`, quantite: 1, prixUnitaire: montantFournitures }],
        compteAchatsNumero: '6053',
      });
      facturesAchatMois.push({ facture: fournitures, mode: 'especes', jour: 20, compteBancaireId: null });
    }
    if (mois === 3 || mois === 6 || mois === 9 || mois === 12) {
      const honoraires = await createSupplierInvoice(tx, ctx, {
        fournisseur: F_Honoraires, numero: ids.purchaseInvoiceNumber(++numeroFactureAchat),
        date: d2025(mois, 14), echeance: d2025(mois, 28),
        lines: [{ description: `Honoraires d'expertise — trimestre ${Math.ceil(mois / 3)}`, quantite: 1, prixUnitaire: 100000 }],
        compteAchatsNumero: '6226',
      });
      // Décembre : honoraires impayés au 31/12 (solde fournisseur non nul).
      facturesAchatMois.push({ facture: honoraires, mode: mois === 12 ? null : 'virement', jour: 25, compteBancaireId: mois === 12 ? null : banque.id });
    }
    for (const { facture } of facturesAchatMois) {
      summary.facturesAchat += 1;
      summary.achatsHT = round2(summary.achatsHT + facture.totalHT);
      summary.achatsTVA = round2(summary.achatsTVA + facture.totalTVA);
      summary.achatsTTC = round2(summary.achatsTTC + facture.totalTTC);
      tvaDeductibleMois = round2(tvaDeductibleMois + facture.totalTVA);
    }
    for (const { facture, mode, jour, compteBancaireId } of facturesAchatMois) {
      if (!mode) continue; // honoraires de décembre : impayés au 31/12
      await paySupplierInvoice(tx, ctx, facture, {
        montant: facture.totalTTC, modePaiement: mode, date: d2025(mois, jour),
        compteBancaireId,
        reference: `PAI-F-${EXERCICE_YEAR}-${entrepriseId}-${String(++numeroPaiementFournisseur).padStart(4, '0')}`,
      });
      summary.decaissementsFournisseurs = round2(summary.decaissementsFournisseurs + facture.totalTTC);
    }

    // --- Dépôt du chèque de mai (10 juin).
    if (mois === 6 && paiementChequeMai) {
      await depositCheque(tx, ctx, paiementChequeMai, {
        dateDepot: d2025(6, 10), compteBancaireId: banque.id,
      });
      summary.chequesDeposes += 1;
    }

    // --- Avoir client (15 juin) sur la facture B de mars (payée) :
    // --- HT 15 000, TVA 2 700, TTC 17 700 (D 709 / D 443 / C 411 ;
    // --- solde de la facture = −17 700).
    if (mois === 6 && factureMarsB) {
      const avoirHT = 15000;
      const avoirTVA = round2(avoirHT * TVA_RATE);
      const avoirTTC = round2(avoirHT + avoirTVA);
      const compte709 = await getCompte('709');
      const compte443 = await getCompte('443');
      const compte411 = await getCompte('411');
      const [avoir] = await tx.insert(ajustementsTiers).values({
        entrepriseId, type: 'credit_client', numero: `AVC-${EXERCICE_YEAR}-${entrepriseId}-0001`,
        factureId: factureMarsB.id, clientId: factureMarsB.clientId, dateNote: d2025(6, 15),
        totalHT: avoirHT.toFixed(2), totalTVA: avoirTVA.toFixed(2), totalTTC: avoirTTC.toFixed(2),
        compteAjustementId: compte709.id,
        motif: 'Avoir client — geste commercial sur la facture de mars (démo).', userId,
      }).returning();
      await createEcritureComptable({
        entrepriseId, journalCode: 'OD', journalNom: 'Journal des Opérations Diverses', journalType: 'od',
        dateEcriture: d2025(6, 15), libelle: `Avoir client ${avoir.numero} — ${ctx.clientNomById[factureMarsB.clientId]}`,
        numeroPiece: avoir.numero,
        lignes: [
          { compteComptableId: compte709.id, debit: avoirHT, credit: 0, libelle: 'Avoir client — remise accordée' },
          { compteComptableId: compte443.id, debit: avoirTVA, credit: 0, libelle: 'TVA sur avoir client' },
          { compteComptableId: compte411.id, debit: 0, credit: avoirTTC, libelle: `Avoir client ${ctx.clientNomById[factureMarsB.clientId]}` },
        ],
        valide: true, executor: tx, cache: ctx.cacheComptes,
      });
      await tx.update(factures).set({ soldeRestant: '-17700.00' }).where(eq(factures.id, factureMarsB.id));
      await tx.update(clients).set({
        soldeDu: sql`${clients.soldeDu} - ${avoirTTC.toFixed(2)}`,
      }).where(eq(clients.id, factureMarsB.clientId));
      summary.avoirHT = round2(summary.avoirHT + avoirHT);
      summary.avoirTTC = round2(summary.avoirTTC + avoirTTC);
    }

    // --- Note de frais employé (jour 10, alternance Aya/Kofi).
    const estAya = mois % 2 === 1;
    const montantNote = NOTE_FRAIS_MONTANTS[mois - 1];
    const categorieNote = estAya ? categories.Transport : categories.Mission;
    const modeRemboursement = estAya ? 'especes' : 'virement';
    await createExpenseNote(tx, ctx, {
      employeUserId: estAya ? userId : kofiUser.id,
      categorie: categorieNote,
      montant: montantNote,
      date: d2025(mois, 10),
      description: `${categorieNote.nom} — ${estAya ? 'Aya Kouassi' : 'Kofi Mensah'} — ${pad2(mois)}/${EXERCICE_YEAR}`,
      modeRemboursement,
      compteBancaireId: modeRemboursement === 'virement' ? banque.id : null,
      reference: `RMB-DEMO-${EXERCICE_YEAR}-${entrepriseId}-${String(++numeroNoteFrais).padStart(3, '0')}`,
    });
    summary.notesFrais += 1;
    summary.notesFraisMontant = round2(summary.notesFraisMontant + montantNote);

    // --- OD manuelles : provision (mars) ; frais bancaires (sept.).
    if (mois === 3) {
      const compte681 = await getCompte('681');
      const compte428 = await getCompte('428');
      await createEcritureComptable({
        entrepriseId, journalCode: 'OD', journalNom: 'Journal des Opérations Diverses', journalType: 'od',
        dateEcriture: d2025(3, 20), libelle: 'Provision pour charges (démo)',
        numeroPiece: 'OD-PROVISION-DEMO-2025',
        lignes: [
          { compteComptableId: compte681.id, debit: 20000, credit: 0, libelle: 'Provision pour charges' },
          { compteComptableId: compte428.id, debit: 0, credit: 20000, libelle: 'Provision pour charges à payer' },
        ],
        valide: true, executor: tx, cache: ctx.cacheComptes,
      });
    }
    if (mois === 9) {
      const compte626 = await getCompte('626');
      await createEcritureComptable({
        entrepriseId, journalCode: 'BQ', journalNom: 'Journal de Banque', journalType: 'banque',
        dateEcriture: d2025(9, 10), libelle: 'Frais bancaires — septembre 2025',
        numeroPiece: 'OD-FRAIS-BANC-2025-09',
        lignes: [
          { compteComptableId: compte626.id, debit: 8500, credit: 0, libelle: 'Frais bancaires' },
          { compteComptableId: compte52.id, debit: 0, credit: 8500, libelle: 'Frais bancaires' },
        ],
        valide: true, executor: tx, cache: ctx.cacheComptes,
      });
      await enregistrerDecaissementTresorerie({
        entrepriseId, montant: 8500, dateTransaction: d2025(9, 10),
        reference: 'OD-FRAIS-BANC-2025-09', numeroPiece: 'OD-FRAIS-BANC-2025-09',
        modePaiement: 'virement', compteBancaireId: banque.id,
        description: 'Frais bancaires — septembre 2025 (démo)', categorie: 'Banque',
        tiersNom: 'Banque Atlantique', userId, executor: tx,
      });
    }

    tvaMois.push({ mois, collectee: tvaCollecteeMois, deductible: tvaDeductibleMois });
  }

  // Déclarations TVA : 12, toutes payées par virement.
  // Janv.–nov. : déclarées le 5 du mois suivant, payées le 6 ;
  // décembre : déclarée et payée le 31/12/2025 (simplification de la
  // démo — en réel, la TVA de décembre se paie en janvier — pour que
  // l'exercice 2025 soit complet et clôturable avec 12 paiements).
  for (const { mois, collectee, deductible } of tvaMois) {
    const net = round2(collectee - deductible);
    const periode = `${EXERCICE_YEAR}-${pad2(mois)}`;
    const estDecembre = mois === 12;
    const dateDeclaration = estDecembre
      ? new Date(`${d2025(12, 31)}T09:00:00.000Z`)
      : new Date(`${EXERCICE_YEAR}-${pad2(mois + 1)}-05T09:00:00.000Z`);
    const datePaiement = estDecembre
      ? new Date(`${d2025(12, 31)}T09:00:00.000Z`)
      : new Date(`${EXERCICE_YEAR}-${pad2(mois + 1)}-06T09:00:00.000Z`);
    await createMonthlyTvaDeclaration(tx, ctx, {
      periode, dateDeclaration, datePaiement, montant: net,
      reference: `PAY-TVA-${periode}-DEMO-${entrepriseId}`,
    });
    summary.tvaCollectee = round2(summary.tvaCollectee + collectee);
    summary.tvaDeductible = round2(summary.tvaDeductible + deductible);
    summary.tvaPayee = round2(summary.tvaPayee + net);
    summary.declarationsTva += 1;
  }

  // Rapprochements bancaires : 30/06 et 31/12 (écart 0 attendu).
  const rapprochement1 = await createReconciliation(tx, ctx, {
    dateDebut: d2025(1, 1), dateFin: d2025(6, 30),
    dateRapprochement: d2025(7, 2),
    notes: 'Rapprochement semestriel — exercice de démonstration 2025.',
  });
  summary.rapprochements.push({
    periode: `${EXERCICE_YEAR}-01 → ${EXERCICE_YEAR}-06`, lignes: rapprochement1.lignes, ecart: rapprochement1.ecart,
  });
  const rapprochement2 = await createReconciliation(tx, ctx, {
    dateDebut: d2025(7, 1), dateFin: d2025(12, 31),
    dateRapprochement: `${EXERCICE_YEAR + 1}-01-05`,
    notes: 'Rapprochement annuel — exercice de démonstration 2025.',
  });
  summary.rapprochements.push({
    periode: `${EXERCICE_YEAR}-07 → ${EXERCICE_YEAR}-12`, lignes: rapprochement2.lignes, ecart: rapprochement2.ecart,
  });

  // CLÔTURE de l'exercice 2025 (le chèque d'octobre reste « à déposer » :
  // il est hors résultat, il reste en trésorerie 513).
  const cloture = await executerClotureExercice({
    entrepriseId, annee: EXERCICE_YEAR, userId, executor: tx,
  });
  summary.cloture = cloture;

  // --- Opérations du JOUR (date de `now` : création ou reset). ---
  // Le tableau de bord (« Aujourd'hui »), l'onglet Reçus et le rapport
  // du jour filtrent sur la date réelle : sans opérations datées
  // d'aujourd'hui, la démo y serait vide (tout l'exercice est en
  // 2025). Ces 4 opérations sont datées de `now` à chaque reset, donc
  // la démo est vivante chaque matin. Elles sont dans l'exercice 2026
  // (ouvert, après la clôture 2025) et ne changent pas le résultat
  // 2025 (+1 412 500).
  const jourISO = isoDate(now);
  const echeanceJour = (delaiJours) => new Date(now.getTime() + delaiJours * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const anneeJour = now.getFullYear();
  const moisJour = pad2(now.getMonth() + 1);
  summary.jour.date = jourISO;
  const factureJour1 = await createInvoice(tx, ctx, {
    numero: ids.invoiceNumber(anneeJour, 1),
    client: C1, date: jourISO, echeance: echeanceJour(C1.delaiPaiement),
    statut: 'envoyee',
    lines: [{ produitId: P1.id, description: P1.nom, quantite: 1, prixUnitaire: 75000 }],
    notes: 'Facture du jour — démonstration (régénérée à chaque reset).',
  });
  await payInvoice(tx, ctx, factureJour1, {
    montant: factureJour1.totalTTC, modePaiement: 'mobile_money', date: jourISO,
    compteBancaireId: tmoney.id, reference: `TM-FACT-${anneeJour}-${entrepriseId}-0001`,
  });
  const factureJour2 = await createInvoice(tx, ctx, {
    numero: ids.invoiceNumber(anneeJour, 2),
    client: C3, date: jourISO, echeance: echeanceJour(C3.delaiPaiement),
    statut: 'envoyee',
    lines: [{ produitId: P4.id, description: P4.nom, quantite: 2, prixUnitaire: 20000 }],
    notes: 'Facture du jour — démonstration (régénérée à chaque reset).',
  });
  await payInvoice(tx, ctx, factureJour2, {
    montant: factureJour2.totalTTC, modePaiement: 'especes', date: jourISO,
    reference: `ESP-FACT-${anneeJour}-${entrepriseId}-0002`,
  });
  summary.jour.factures = 2;
  summary.jour.ventesTTC = round2(factureJour1.totalTTC + factureJour2.totalTTC);
  summary.jour.encaissements = summary.jour.ventesTTC;
  await createExpenseNote(tx, ctx, {
    employeUserId: userId, categorie: categories.Transport, montant: 15000,
    date: jourISO, description: `Transport — Aya Kouassi — ${moisJour}/${anneeJour} (démo du jour)`,
    modeRemboursement: 'especes', compteBancaireId: null,
    reference: `RMB-DEMO-${anneeJour}-${entrepriseId}-001`,
  });
  summary.jour.depenses = 1;
  summary.jour.depensesMontant = 15000;
  const loyerJour = await createSupplierInvoice(tx, ctx, {
    fournisseur: F_Loyer, numero: `FACT-ACH-${anneeJour}-${entrepriseId}-0001`,
    date: jourISO, echeance: echeanceJour(F_Loyer.delaiPaiement),
    lines: [{ description: `Loyer bureau — ${moisJour}/${anneeJour}`, quantite: 1, prixUnitaire: 75000 }],
    compteAchatsNumero: '613',
  });
  // Partiellement payée (acompte espèces 30 000) : le statut
  // « partiellement_payee », l'historique des décaissements et le
  // relevé fournisseur ont du contenu dans la période courante, et
  // il reste 58 500 à payer.
  await paySupplierInvoice(tx, ctx, loyerJour, {
    montant: 30000, modePaiement: 'especes', date: jourISO,
    compteBancaireId: null,
    reference: `PAI-F-${anneeJour}-${entrepriseId}-0001`,
  });
  summary.jour.facturesAchat = 1;
  summary.jour.achatsTTC = loyerJour.totalTTC;
  summary.jour.decaissementsFournisseurs = 30000;

  // --- Opérations RÉCENTES : états non terminés (Cap, 11 déc. 2026).
  // La démo complète montre aussi ce qui est en cours : une facture
  // brouillon (il y a 2 jours) et une note de frais en attente
  // d'approbation (il y a 3 jours). Datées relativement à `now`
  // pour rester « récentes » après chaque reset nocturne.
  const ilYaJours = (n) => isoDate(new Date(now.getTime() - n * 24 * 60 * 60 * 1000));
  const factureBrouillon = await createInvoice(tx, ctx, {
    numero: ids.invoiceNumber(anneeJour, 3),
    client: C2, date: ilYaJours(2), echeance: echeanceJour(C2.delaiPaiement),
    statut: 'brouillon',
    lines: [{ produitId: P4.id, description: P4.nom, quantite: 3, prixUnitaire: 20000 }],
    notes: 'Facture brouillon — démonstration (régénérée à chaque reset).',
  });
  summary.recents.factureBrouillonTTC = factureBrouillon.totalTTC;
  const [noteEnAttente] = await tx.insert(depenses).values({
    entrepriseId, employeId: kofiUser.id, categorieId: categories.Mission.id,
    montant: '20000.00', dateDepense: ilYaJours(3),
    description: `Mission — Kofi Mensah — ${moisJour}/${anneeJour} (démo, en attente)`,
    statut: 'en_attente', montantApprouve: '0', montantRembourse: '0',
  }).returning();
  for (const etape of ['manager', 'comptable']) {
    await tx.insert(approvalsDepenses).values({
      entrepriseId, depenseId: noteEnAttente.id, etape,
      statut: 'en_attente', approbateurId: userId,
    });
  }
  summary.recents.noteFraisEnAttente = 20000;

  // Session (comme au login) + audit de connexion.
  if (token && refreshToken) {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await tx.insert(sessions).values({
      userId, enterpriseId: entrepriseId,
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      refreshTokenHash: crypto.createHash('sha256').update(refreshToken).digest('hex'),
      ipAddress: ipAddress || 'inconnue', userAgent: userAgent || null, expiresAt,
    });
    await tx.insert(auditConnexions).values({
      userId, enterpriseId: entrepriseId, type: 'login',
      ipAddress: ipAddress || 'inconnue', userAgent: userAgent || null, statut: 'success',
    });
    await tx.update(users).set({ lastLogin: new Date() }).where(eq(users.id, userId));
  }

  return {
    entrepriseId, userId, employeId: employeAya.id,
    factures: numerosFacturesVente,
    comptesBancaires: { banque: banque.id, caisse: caisse.id, tmoney: tmoney.id },
    summary,
  };
}

// ---------------------------------------------------------------------------
// Création complète d'une entreprise démo (route POST /api/auth/demo).
// ---------------------------------------------------------------------------
export async function createDemoEnterprise({ ipAddress, userAgent, countTowardLimit = true } = {}) {
  if (countTowardLimit) await checkDemoRateLimit(ipAddress);
  const h = crypto.randomBytes(6).toString('hex');
  const demoEmail = `demo-${h}@${DEMO_EMAIL_DOMAIN}`;
  const passwordHash = await hashPassword(crypto.randomBytes(32).toString('hex'));

  const { newEntreprise, newUser } = await db.transaction(async (tx) => {
    const [createdEntreprise] = await tx.insert(entreprises).values({
      nom: 'Entreprise de démonstration (services)',
      adresse: 'Lomé, Togo (démo)',
      ville: 'Lomé',
      pays: 'Togo',
      telephone: '+228 90 00 00 00',
      email: demoEmail,
      tauxTva: '18.00',
      systemeComptable: 'SYSCOHADA',
      // Année fiscale explicite = exercice de la démo (2025, clôturé
      // par le seed) — le tableau de bord affiche alors l'exercice
      // 2025, pas une année vide.
      debutAnneeFiscale: `${EXERCICE_YEAR}-01-01`,
      finAnneeFiscale: `${EXERCICE_YEAR}-12-31`,
      devise: 'XOF',
      actif: true,
      isDemo: true,
    }).returning();
    const [createdUser] = await tx.insert(users).values({
      entrepriseId: createdEntreprise.id,
      username: `demo_${h}`,
      email: demoEmail,
      passwordHash,
      nom: 'Démonstration',
      prenom: '',
      role: 'admin',
      actif: true,
    }).returning();
    // Ligne 'actif' DANS LA MÊME transaction : sans elle, le premier
    // appel authentifié auto-créerait une ligne 'trial' (legacy) et la
    // démo expirerait en 30 jours. Pas d'abonnement Lite.
    await tx.insert(saasClients).values({
      entrepriseId: createdEntreprise.id,
      statut: 'actif',
      source: 'demo',
      notes: 'Démonstration publique — entreprise jetable, purge automatique.',
    });
    if (countTowardLimit) await recordDemoCreation(ipAddress, tx);
    return { newEntreprise: createdEntreprise, newUser: createdUser };
  });

  try {
    await initializeSyscohadaForEnterprise(newEntreprise.id);
    const token = generateToken(newUser);
    const refreshToken = generateRefreshToken(newUser);
    const seedResult = await db.transaction(async (tx) => {
      return seedDemoEnterprise(newEntreprise.id, newUser.id, tx, {
        token, refreshToken, ipAddress, userAgent,
      });
    });
    return {
      user: {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        nom: newUser.nom,
        prenom: newUser.prenom,
        role: newUser.role,
        entrepriseId: newUser.entrepriseId,
        trialEndsAt: null,
        isDemo: true,
      },
      entreprise: newEntreprise,
      token,
      refreshToken,
      isDemo: true,
      fromPool: false,
      summary: seedResult.summary,
    };
  } catch (error) {
    // Nettoyage compensatoire : une démo à moitié seedée ne doit pas rester.
    try {
      await db.transaction(async (tx) => {
        await deleteEnterpriseData(tx, newEntreprise.id, demoEmail);
      });
    } catch (cleanupError) {
      console.error('Nettoyage démo incomplète impossible:', cleanupError?.message || cleanupError);
    }
    throw error;
  }
}
