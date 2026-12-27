import { db } from '../db.js';
import { journaux, ecritures, lignesEcritures, comptesComptables, comptesBancaires, parametresComptables } from '../schema.js';
import { accountCode, loadAccountingSettings, DEFAULT_ACCOUNT_CODES } from './accountingSettings.js';
import { eq, and, sql } from 'drizzle-orm';
import {
  assertBalancedJournalLines,
  buildCustomerPaymentLines,
  buildSupplierPaymentDiscountLines,
} from './liteAccountingRules.js';

const JOURNAL_CODES = {
  ACHATS: 'AC',
  VENTES: 'VT',
  BANQUE: 'BQ',
  CAISSE: 'CA',
  OD: 'OD'
};

// Les comptes utilisés par les écritures automatiques ne sont plus
// codés en dur ici : ce sont les réglages par entreprise de
// accountingSettings.js (défauts SYSCOHADA = comptes historiques,
// modifiables dans les Réglages, aucun code bloqué — règle Cap,
// 11 déc. 2026). COMPTES_SYSCOHADA ne subsiste que comme alias des
// défauts pour les anciens imports.
const COMPTES_SYSCOHADA = {
  STOCK_MARCHANDISES: DEFAULT_ACCOUNT_CODES.stock,
  FOURNISSEURS: DEFAULT_ACCOUNT_CODES.fournisseurs,
  FOURNISSEURS_FACTURES_NON_PARVENUES: DEFAULT_ACCOUNT_CODES.fournisseursFacturesNonParvenues,
  CLIENTS: DEFAULT_ACCOUNT_CODES.clients,
  PERSONNEL_AVANCES: DEFAULT_ACCOUNT_CODES.personnel,
  ETAT_TVA_DUE: DEFAULT_ACCOUNT_CODES.tvaDue,
  ETAT_IMPOTS: DEFAULT_ACCOUNT_CODES.etatImpots,
  BANQUE: DEFAULT_ACCOUNT_CODES.banque,
  CAISSE: DEFAULT_ACCOUNT_CODES.caisse,
  ACHATS_MARCHANDISES: DEFAULT_ACCOUNT_CODES.achatsMarchandises,
  ACHATS_SERVICES: DEFAULT_ACCOUNT_CODES.achatsServices,
  AUTRES_CHARGES_EXTERNES: DEFAULT_ACCOUNT_CODES.autresChargesExternes,
  VENTES_MARCHANDISES: DEFAULT_ACCOUNT_CODES.ventes,
  TVA_DEDUCTIBLE: DEFAULT_ACCOUNT_CODES.tvaDeductible,
  TVA_COLLECTEE: DEFAULT_ACCOUNT_CODES.tvaCollectee,
  ECARTS_PRIX: DEFAULT_ACCOUNT_CODES.ecartsPrix,
};

// ---------------------------------------------------------------------------
// Cache explicite des comptes / journaux / paramètres (28 nov. 2026,
// performance démo) : le seed de démo résout les mêmes comptes des dizaines
// de fois dans une même transaction (44 lectures de comptes, 19 du journal,
// 19 des paramètres). Le cache est un simple objet créé par l'appelant
// (creerCacheComptes()) et passé explicitement : SANS lui, chaque fonction
// fait exactement les mêmes requêtes qu'avant (même ordre, même nombre) —
// les tests sur base factice et les routes live ne changent pas. Seuls les
// résultats trouvés sont cachés (un compte absent est re-cherché : il peut
// être créé plus tard dans la même transaction).
// ---------------------------------------------------------------------------
export function creerCacheComptes() {
  return {
    comptesParNumero: new Map(),
    comptesParId: new Map(),
    journaux: new Map(),
    parametres: undefined,
    parametresLus: false,
    accountingSettings: undefined,
  };
}

export async function getOrCreateJournal(entrepriseId, code, nom, type, executor = db, cache = null) {
  const cleJournal = `${entrepriseId}:${code}`;
  if (cache?.journaux.has(cleJournal)) return cache.journaux.get(cleJournal);
  let journal = await executor.select().from(journaux)
    .where(and(eq(journaux.entrepriseId, entrepriseId), eq(journaux.code, code)))
    .limit(1);

  if (journal.length === 0) {
    const [newJournal] = await executor.insert(journaux).values({
      entrepriseId,
      code,
      nom,
      type,
      actif: true
    }).returning();
    if (cache) cache.journaux.set(cleJournal, newJournal);
    return newJournal;
  }
  if (cache) cache.journaux.set(cleJournal, journal[0]);
  return journal[0];
}

export async function getCompteByNumero(entrepriseId, numero, executor = db, cache = null) {
  const cle = `${entrepriseId}:${numero}`;
  if (cache?.comptesParNumero.has(cle)) return cache.comptesParNumero.get(cle);
  const comptes = await executor.select().from(comptesComptables)
    .where(and(
      eq(comptesComptables.entrepriseId, entrepriseId),
      sql`${comptesComptables.numero} LIKE ${numero + '%'}`
    ));
  // Le code exact gagne toujours : configurer 705 ne doit pas retomber
  // sur un sous-compte 7051 parce que la base le renvoie en premier.
  // Sans code exact, le préfixe le plus court (le compte principal).
  const cible = String(numero);
  const compte = comptes.find((item) => String(item.numero) === cible)
    || [...comptes].sort((a, b) => String(a.numero).length - String(b.numero).length
      || String(a.numero).localeCompare(String(b.numero)))[0]
    || null;
  if (cache && compte) cache.comptesParNumero.set(cle, compte);
  return compte;
}

export async function getCompteById(compteId, executor = db, cache = null) {
  if (cache?.comptesParId.has(compteId)) return cache.comptesParId.get(compteId);
  const [compte] = await executor.select().from(comptesComptables)
    .where(eq(comptesComptables.id, compteId));
  if (cache && compte) cache.comptesParId.set(compteId, compte);
  return compte;
}

// Compte du grand livre d'un règlement : le compte bancaire désigné
// et son rattachement comptable (comptes_bancaires.compte_comptable_id)
// priment — c'est le choix de l'utilisateur. Sans rattachement, on
// retombe sur le compte configuré de l'entreprise (banque / caisse /
// chèques à encaisser selon le mode), défaut SYSCOHADA.
export async function resolveCompteTresorerie({ entrepriseId, modePaiement, compteBancaireId = null, executor = db, cache = null, settings = null }) {
  const reglages = settings || await loadAccountingSettings(entrepriseId, executor, cache);
  if (compteBancaireId && modePaiement !== 'cheque') {
    try {
      const findFirst = executor?.query?.comptesBancaires?.findFirst;
      if (typeof findFirst === 'function') {
        const compteBancaire = await findFirst.call(executor.query.comptesBancaires, {
          where: and(
            eq(comptesBancaires.id, Number(compteBancaireId)),
            eq(comptesBancaires.entrepriseId, entrepriseId),
          ),
        });
        if (compteBancaire?.compteComptableId) {
          const rattache = await getCompteById(compteBancaire.compteComptableId, executor, cache);
          if (rattache && rattache.entrepriseId === entrepriseId) return rattache;
        }
      }
    } catch {
      // Repli sur le compte configuré ci-dessous.
    }
  }
  const cle = modePaiement === 'especes' ? 'caisse'
    : modePaiement === 'cheque' ? 'chequesAEncaisser'
      : 'banque';
  return getCompteByNumero(entrepriseId, accountCode(reglages, cle), executor, cache);
}

export async function generateNumeroEcriture(entrepriseId, journalCode, executor = db, cache = null, dateEcriture = null) {
  // Le préfixe n'est pas utilisé dans le numéro retourné
  // (journalCode-année-compteur). Avec un cache, il n'est lu qu'une fois
  // par transaction ; sans cache, le comportement est inchangé (lu à
  // chaque appel). Le COUNT, lui, reste calculé à chaque appel : la
  // numérotation séquentielle doit refléter les écritures déjà insérées
  // dans cette transaction.
  // NE PAS SUPPRIMER cette lecture (3 déc. 2026) : elle est sans effet
  // en production (préfixe ignoré) mais les tests sur base factice
  // comptent les SELECT dans l'ordre — la retirer décale toute la file
  // et casse lite-sale / remboursement (compte 47).
  let prefix;
  if (cache) {
    if (!cache.parametresLus) {
      const params = await executor.select().from(parametresComptables)
        .where(eq(parametresComptables.entrepriseId, entrepriseId))
        .limit(1);
      cache.parametres = params[0] || null;
      cache.parametresLus = true;
    }
    prefix = cache.parametres?.prefixeEcritures || 'EC';
  } else {
    const params = await executor.select().from(parametresComptables)
      .where(eq(parametresComptables.entrepriseId, entrepriseId))
      .limit(1);
    prefix = params[0]?.prefixeEcritures || 'EC';
  }
  void prefix;
  // Année = celle de LA DATE DE L'ÉCRITURE (démo 2025, 3 déc. 2026) :
  // compter sur l'année courante donnait le même numéro
  // (XX-2026-00001) à toutes les écritures d'un exercice antérieur.
  const year = dateEcriture ? Number(String(dateEcriture instanceof Date ? dateEcriture.toISOString() : dateEcriture).slice(0, 4)) : new Date().getFullYear();
  
  const count = await executor.select({ count: sql`COUNT(*)` })
    .from(ecritures)
    .where(and(
      eq(ecritures.entrepriseId, entrepriseId),
      sql`EXTRACT(YEAR FROM ${ecritures.dateEcriture}) = ${year}`
    ));
  
  const nextNum = (parseInt(count[0]?.count || 0) + 1).toString().padStart(5, '0');
  return `${journalCode}-${year}-${nextNum}`;
}

export async function createEcritureComptable(params) {
  const {
    entrepriseId,
    journalCode,
    journalNom,
    journalType,
    dateEcriture,
    libelle,
    numeroPiece,
    lignes,
    valide = false,
    sourceType = null,
    sourceId = null,
    executor = db,
    // Cache explicite (creerCacheComptes(), 28 nov. 2026, perf démo) :
    // sans lui, le comportement est strictement inchangé.
    cache = null
  } = params;

  const journal = await getOrCreateJournal(entrepriseId, journalCode, journalNom, journalType, executor, cache);
  const numeroEcriture = await generateNumeroEcriture(entrepriseId, journalCode, executor, cache, dateEcriture);

  if (!Array.isArray(lignes) || lignes.length < 2) {
    throw new Error('Une écriture comptable doit contenir au moins deux lignes');
  }

  const lignesResolues = [];
  for (const ligne of lignes) {
    let compteId = ligne.compteComptableId;
    if (!compteId && ligne.numeroCompte) {
      const compte = await getCompteByNumero(entrepriseId, ligne.numeroCompte, executor, cache);
      compteId = compte?.id;
    }
    if (!compteId) {
      throw new Error(`Compte comptable introuvable pour la ligne « ${ligne.libelle || libelle} »`);
    }

    // Validation d'appartenance au plan de l'entreprise. Avec un cache,
    // elle passe par getCompteById (28 nov. 2026, perf démo : la requête
    // inline relisait le même compte à chaque ligne — 44 lectures pour
    // 19 écritures). Sans cache, la requête d'origine est conservée à
    // l'identique. Même résultat, même message d'erreur dans les deux cas.
    if (cache) {
      const compteValide = await getCompteById(Number(compteId), executor, cache);
      if (!compteValide || compteValide.entrepriseId !== entrepriseId) {
        throw new Error(`Le compte comptable ${compteId} n’appartient pas à cette entreprise`);
      }
    } else {
      const [compteValide] = await executor.select({ id: comptesComptables.id })
        .from(comptesComptables)
        .where(and(
          eq(comptesComptables.id, Number(compteId)),
          eq(comptesComptables.entrepriseId, entrepriseId),
        ))
        .limit(1);
      if (!compteValide) {
        throw new Error(`Le compte comptable ${compteId} n’appartient pas à cette entreprise`);
      }
    }

    const debit = Number(ligne.debit || 0);
    const credit = Number(ligne.credit || 0);
    if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0
      || (debit > 0 && credit > 0)) {
      throw new Error('Montants de ligne comptable invalides');
    }
    lignesResolues.push({ ...ligne, compteComptableId: Number(compteId), debit, credit });
  }

  const totals = assertBalancedJournalLines(lignesResolues);
  const totalDebit = totals.debit;
  const totalCredit = totals.credit;

  const [ecriture] = await executor.insert(ecritures).values({
    entrepriseId,
    journalId: journal.id,
    numeroEcriture,
    dateEcriture,
    libelle,
    numeroPiece,
    valide,
    totalDebit: totalDebit.toFixed(2),
    totalCredit: totalCredit.toFixed(2)
  }).returning();

  // Lignes en UNE seule requête multi-lignes (28 nov. 2026, perf démo) :
  // la boucle faisait un INSERT par ligne (44 requêtes pour 19 écritures).
  await executor.insert(lignesEcritures).values(lignesResolues.map((ligne) => ({
    ecritureId: ecriture.id,
    compteComptableId: ligne.compteComptableId,
    debit: ligne.debit.toFixed(2),
    credit: ligne.credit.toFixed(2),
    libelle: ligne.libelle || libelle,
    entrepriseId,
  })));

  return ecriture;
}

export async function createEcritureReception(params) {
  const {
    entrepriseId,
    receptionNumero,
    dateReception,
    fournisseurNom,
    totalHT,
    executor = db,
    cache = null
  } = params;

  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compteStock = await getCompteByNumero(entrepriseId, accountCode(settings, 'stock'), executor, cache);
  const compte408 = await getCompteByNumero(entrepriseId, accountCode(settings, 'fournisseursFacturesNonParvenues'), executor, cache);

  if (!compteStock || !compte408) {
    console.warn('Comptes comptables (stock ou factures non parvenues) non configurés pour entreprise', entrepriseId);
    return null;
  }

  const ecrituresLignes = [
    {
      compteComptableId: compteStock.id,
      debit: totalHT,
      credit: 0,
      libelle: `Stock réceptionné - ${receptionNumero}`
    },
    {
      compteComptableId: compte408.id,
      debit: 0,
      credit: totalHT,
      libelle: `Fournisseur facture non parvenue - ${fournisseurNom}`
    }
  ];

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateReception,
    libelle: `Réception ${receptionNumero} - ${fournisseurNom}`,
    numeroPiece: receptionNumero,
    lignes: ecrituresLignes,
    valide: false,
    executor,
    cache
  });
}

export async function createEcritureFactureAchat(params) {
  const {
    entrepriseId,
    numeroFacture,
    dateFacture,
    fournisseurNom,
    fournisseurCompteId,
    totalHT,
    totalTVA = 0,
    totalTTC,
    montantPending = 0,
    ecartPrix = 0,
    // Compte de charge de l'achat (défaut historique : 601 achats de
    // marchandises). Lite = services uniquement : un fournisseur de
    // services se comptabilise en 61/62 (ex. loyer 613, télécom 625,
    // fournitures 6053) — l'appelant précise le compte, sinon 601.
    compteAchatsNumero = null,
    // Sans compte explicite : 'marchandises' (défaut historique de ce
    // service, 601) ou 'services' (factures fournisseurs Lite, 62) —
    // dans les deux cas le numéro vient des réglages de l'entreprise.
    typeAchats = 'marchandises',
    // Exécuteur (transaction du seed démo) et cache des comptes — sans
    // eux, l'écriture sortait de la transaction (écritures sur `db`
    // global, non annulées en cas d'échec du seed).
    executor = db,
    cache = null,
  } = params;

  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compte401 = fournisseurCompteId ? await getCompteById(fournisseurCompteId, executor, cache) : await getCompteByNumero(entrepriseId, accountCode(settings, 'fournisseurs'), executor, cache);
  const compte408 = await getCompteByNumero(entrepriseId, accountCode(settings, 'fournisseursFacturesNonParvenues'), executor, cache);
  const compteTVA = await getCompteByNumero(entrepriseId, accountCode(settings, 'tvaDeductible'), executor, cache);
  const compteEcarts = await getCompteByNumero(entrepriseId, accountCode(settings, 'ecartsPrix'), executor, cache);
  const compteAchats = await getCompteByNumero(
    entrepriseId,
    compteAchatsNumero || accountCode(settings, typeAchats === 'services' ? 'achatsServices' : 'achatsMarchandises'),
    executor,
    cache,
  );

  const ecrituresLignes = [];

  if (montantPending > 0 && compte408) {
    ecrituresLignes.push({
      compteComptableId: compte408.id,
      debit: montantPending,
      credit: 0,
      libelle: `Régularisation facture non parvenue - ${numeroFacture}`
    });
  }

  if (ecartPrix !== 0 && compteEcarts) {
    if (ecartPrix > 0) {
      ecrituresLignes.push({
        compteComptableId: compteEcarts.id,
        debit: Math.abs(ecartPrix),
        credit: 0,
        libelle: `Écart de prix défavorable - ${numeroFacture}`
      });
    } else {
      ecrituresLignes.push({
        compteComptableId: compteEcarts.id,
        debit: 0,
        credit: Math.abs(ecartPrix),
        libelle: `Écart de prix favorable - ${numeroFacture}`
      });
    }
  }

  if (montantPending === 0 && compteAchats) {
    ecrituresLignes.push({
      compteComptableId: compteAchats.id,
      debit: totalHT,
      credit: 0,
      libelle: `Achat marchandises - ${numeroFacture}`
    });
  }

  if (totalTVA > 0 && compteTVA) {
    ecrituresLignes.push({
      compteComptableId: compteTVA.id,
      debit: totalTVA,
      credit: 0,
      libelle: `TVA déductible - ${numeroFacture}`
    });
  }

  if (compte401) {
    ecrituresLignes.push({
      compteComptableId: compte401.id,
      debit: 0,
      credit: totalTTC,
      libelle: `Fournisseur ${fournisseurNom} - ${numeroFacture}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables configurés pour créer écriture facture achat');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateFacture,
    libelle: `Facture ${numeroFacture} - ${fournisseurNom}`,
    numeroPiece: numeroFacture,
    lignes: ecrituresLignes,
    valide: true,
    executor,
    cache,
  });
}

export async function createEcritureFactureVente(params) {
  const {
    entrepriseId,
    numeroFacture,
    dateFacture,
    clientNom,
    clientCompteId,
    totalHT,
    totalTVA = 0,
    totalTTC,
    valide = false,
    executor = db,
    cache = null
  } = params;

  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compte411 = clientCompteId ? await getCompteById(clientCompteId, executor, cache) : await getCompteByNumero(entrepriseId, accountCode(settings, 'clients'), executor, cache);
  const compteVentes = await getCompteByNumero(entrepriseId, accountCode(settings, 'ventes'), executor, cache);
  const compteTVA = await getCompteByNumero(entrepriseId, accountCode(settings, 'tvaCollectee'), executor, cache);

  const ecrituresLignes = [];

  if (compte411) {
    ecrituresLignes.push({
      compteComptableId: compte411.id,
      debit: totalTTC,
      credit: 0,
      libelle: `Client ${clientNom} - ${numeroFacture}`
    });
  }

  if (compteVentes) {
    ecrituresLignes.push({
      compteComptableId: compteVentes.id,
      debit: 0,
      credit: totalHT,
      libelle: `Vente marchandises - ${numeroFacture}`
    });
  }

  if (totalTVA > 0 && compteTVA) {
    ecrituresLignes.push({
      compteComptableId: compteTVA.id,
      debit: 0,
      credit: totalTVA,
      libelle: `TVA collectée - ${numeroFacture}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables configurés pour créer écriture facture vente');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateFacture,
    libelle: `Facture ${numeroFacture} - ${clientNom}`,
    numeroPiece: numeroFacture,
    lignes: ecrituresLignes,
    valide,
    executor,
    cache
  });
}

export async function createEcriturePaiementFournisseur(params) {
  const {
    entrepriseId,
    reference,
    datePaiement,
    fournisseurNom,
    fournisseurCompteId,
    montant,
    modePaiement,
    compteBancaireId,
    escompteMontant = 0,
    executor = db,
    cache = null
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compte401 = fournisseurCompteId ? await getCompteById(fournisseurCompteId, executor, cache) : await getCompteByNumero(entrepriseId, accountCode(settings, 'fournisseurs'), executor, cache);
  const compteTresorerie = await resolveCompteTresorerie({
    entrepriseId, modePaiement, compteBancaireId, executor, cache, settings,
  });
  const compteEscompte = Number(escompteMontant) > 0
    ? await getCompteByNumero(entrepriseId, accountCode(settings, 'escomptesObtenus'), executor, cache)
    : null;
  const ecrituresLignes = compte401 && compteTresorerie && (Number(escompteMontant) <= 0 || compteEscompte)
    ? buildSupplierPaymentDiscountLines({
      supplierAccountId: compte401.id,
      settlementAccountId: compteTresorerie.id,
      discountAccountId: compteEscompte?.id,
      amount: montant,
      discountAmount: escompteMontant,
      modePaiement,
      reference,
    })
    : [];

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement fournisseur');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Paiement ${fournisseurNom} - ${reference}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor,
    cache
  });
}

export async function createEcriturePaiementClient(params) {
  const {
    entrepriseId,
    reference,
    datePaiement,
    clientNom,
    clientCompteId,
    montant,
    modePaiement,
    compteBancaireId,
    escompteMontant = 0,
    executor = db,
    cache = null
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compte411 = clientCompteId ? await getCompteById(clientCompteId, executor, cache) : await getCompteByNumero(entrepriseId, accountCode(settings, 'clients'), executor, cache);
  const compteTresorerie = await resolveCompteTresorerie({
    entrepriseId, modePaiement, compteBancaireId, executor, cache, settings,
  });
  const compteEscompte = Number(escompteMontant) > 0
    ? await getCompteByNumero(entrepriseId, accountCode(settings, 'escomptesAccordes'), executor, cache)
    : null;
  const ecrituresLignes = compteTresorerie && compte411 && (Number(escompteMontant) <= 0 || compteEscompte)
    ? buildCustomerPaymentLines({
      settlementAccountId: compteTresorerie.id,
      customerAccountId: compte411.id,
      discountAccountId: compteEscompte?.id,
      amount: montant,
      discountAmount: escompteMontant,
      modePaiement,
      reference,
    })
    : [];

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement client');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Encaissement ${clientNom} - ${reference}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor,
    cache
  });
}

export async function createEcritureDepense(params) {
  const {
    entrepriseId,
    reference,
    dateRemboursement,
    employeNom,
    description,
    montant,
    modePaiement,
    compteBancaireId = null,
    executor = db,
    cache = null
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  // Pour le remboursement d'une dépense employé:
  // - On débite le compte Personnel - Avances (421) pour solder l'avance faite par l'employé
  // - On crédite la trésorerie (52 ou 57) pour le décaissement
  // Note: La charge a déjà été comptabilisée lors de l'approbation de la dépense
  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compteAvance = await getCompteByNumero(entrepriseId, accountCode(settings, 'personnel'), executor, cache);
  const compteTresorerie = await resolveCompteTresorerie({
    entrepriseId, modePaiement, compteBancaireId, executor, cache, settings,
  });

  const ecrituresLignes = [];

  if (compteAvance) {
    ecrituresLignes.push({
      compteComptableId: compteAvance.id,
      debit: montant,
      credit: 0,
      libelle: `Remboursement avance ${employeNom}`
    });
  }

  if (compteTresorerie) {
    ecrituresLignes.push({
      compteComptableId: compteTresorerie.id,
      debit: 0,
      credit: montant,
      libelle: `Décaissement remboursement ${employeNom}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture dépense');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: dateRemboursement,
    libelle: `Remboursement dépense ${employeNom} - ${description}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    // Le remboursement solde la dette envers l'employé (421) : il est
    // validé comme l'encaissement client, sinon la dette reste un actif
    // au bilan alors que l'argent a quitté la caisse (exercice 2026 :
    // D 421 / C 57 valide=false, 421 soldé de 15 000).
    valide: true,
    executor,
    cache
  });
}

// Charge d'une note de frais approuvée (workflow d'approbation, comme
// createEcritureChargeNoteFrais côté ComptaOrion) : à l'approbation
// finale, la charge entre au résultat (OD : D charge classe 6 /
// C 421 Personnel - Rémunérations dues). Le remboursement, lui, solde
// ensuite le 421 (createEcritureDepense). Sans cette écriture, la charge
// n'atteignait jamais le résultat (exercice 2026 : dépense de 15 000
// approuvée, aucune écriture, résultat surévalué de 15 000).
export async function createEcritureChargeNoteFraisLite(params) {
  const {
    entrepriseId,
    depenseId,
    dateDepense,
    description,
    montant,
    numeroCompteCharge = null,
    categorieNom = null,
    executor = db,
    cache = null
  } = params;

  const amount = Number(montant);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('Le montant de la dépense approuvée est invalide.'), { status: 400 });
  }

  // Ventile la charge par catégorie selon les réglages de
  // l'entreprise (défauts : 613 loyer, 624 transport, …, repli 62).
  // Aucun code n'est bloqué : un compte de charge défini par
  // l'utilisateur hors classe 6 est accepté tel quel.
  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const numeroCharge = numeroCompteCharge || resolveCompteChargeLite(categorieNom, description, settings);
  let compteCharge = await getCompteByNumero(entrepriseId, numeroCharge, executor, cache);
  if (!compteCharge) compteCharge = await getCompteByNumero(entrepriseId, accountCode(settings, 'autresChargesExternes'), executor, cache);
  const compteAvance = await getCompteByNumero(entrepriseId, accountCode(settings, 'personnel'), executor, cache);

  if (!compteCharge) {
    throw Object.assign(new Error('Le compte de charge configuré est introuvable dans le plan comptable de l’entreprise.'), { status: 400 });
  }
  if (!compteAvance) {
    throw Object.assign(new Error(`Le compte personnel configuré (${accountCode(settings, 'personnel')}) est requis pour comptabiliser cette dépense.`), { status: 400 });
  }

  const reference = `DEP-${Number(depenseId)}`;
  const [existing] = await executor.select().from(ecritures).where(and(
    eq(ecritures.entrepriseId, entrepriseId),
    eq(ecritures.numeroPiece, reference),
  )).limit(1);
  if (existing) {
    throw Object.assign(new Error('Une écriture existe déjà pour cette dépense; vérifiez son historique avant de poursuivre.'), { status: 409 });
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.OD,
    journalNom: 'Journal des opérations diverses',
    journalType: 'OD',
    dateEcriture: dateDepense,
    libelle: `Charge approuvée - ${description}`,
    numeroPiece: reference,
    lignes: [
      { compteComptableId: compteCharge.id, debit: amount, credit: 0, libelle: description },
      { compteComptableId: compteAvance.id, debit: 0, credit: amount, libelle: 'Dette envers l’employé pour dépense approuvée' }
    ],
    valide: true,
    executor,
    cache
  });
}

// Ventilation des dépenses Lite par catégorie (SYSCOHADA).
// On regarde d'abord le nom de la catégorie, puis le libellé de la dépense
// (la catégorie de repli « Divers » ne dit rien du contenu).
// Comptes du plan Lite : loyer 613, transport 624, électricité/eau 6051.
// Repli : 62 « Autres services extérieurs » (comportement historique).
const REGLES_COMPTE_CHARGE_LITE = [
  { mots: ['loyer', 'location', 'bail', 'immobilier', 'loyers'], cle: 'chargeLoyer' },
  { mots: ['transport', 'deplacement', 'carburant', 'essence', 'voyage', 'mission', 'reception'], cle: 'chargeTransport' },
  { mots: ['electricite', 'eau', 'energie'], cle: 'chargeElectriciteEau' },
  { mots: ['fourniture', 'papeterie', 'bureau'], cle: 'chargeFournitures' },
  { mots: ['telephone', 'telecommunication', 'internet', 'telecom'], cle: 'chargeTelecom' },
  { mots: ['honoraire', 'avocat', 'expert', 'consultant', 'intermediaire', 'notaire', 'comptable'], cle: 'chargeHonoraires' },
  { mots: ['publicite', 'marketing', 'communication', 'affiche'], cle: 'chargePublicite' },
  { mots: ['entretien', 'reparation', 'maintenance'], cle: 'chargeEntretien' },
  { mots: ['assurance'], cle: 'chargeAssurance' },
  { mots: ['bancaire', 'banque', 'frais bancaire'], cle: 'chargeFraisBancaires' },
  { mots: ['salaire', 'personnel', 'paie', 'remuneration'], cle: 'chargePersonnel' },
  { mots: ['impot', 'taxe', 'patente'], cle: 'chargeImpotsTaxes' },
];

function normaliserTexteCharge(texte) {
  return String(texte || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ');
}

export function resolveCompteChargeLite(categorieNom, description, settings = null) {
  // Correspondance par mot : un mot-clé correspond si un mot du texte
  // l'égale ou commence par lui (« honoraires », « fournitures », « loyers »).
  // « eau » ne correspond donc pas à « nouveau » (le mot ne commence pas par « eau »).
  const mots = `${normaliserTexteCharge(categorieNom)} ${normaliserTexteCharge(description)}`.split(/\s+/).filter(Boolean);
  for (const regle of REGLES_COMPTE_CHARGE_LITE) {
    if (regle.mots.some((mot) => mots.some((motTexte) => motTexte === mot || motTexte.startsWith(mot)))) return accountCode(settings, regle.cle);
  }
  return accountCode(settings, 'autresChargesExternes');
}

export async function createEcritureDepenseLite(params) {
  const {
    entrepriseId,
    reference,
    dateDepense,
    description,
    montant,
    modePaiement = 'especes',
    categorieNom = null,
    compteBancaireId = null,
    executor = db,
    cache = null
  } = params;

  // Ventile la charge par catégorie selon les réglages de
  // l'entreprise (défauts 613 loyer, 624 transport, 6051 électricité…).
  // Repli sur le compte « autres charges externes » configuré si le
  // compte ciblé n'existe pas dans le plan de l'entreprise.
  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const numeroCharge = resolveCompteChargeLite(categorieNom, description, settings);
  let compteCharge = await getCompteByNumero(entrepriseId, numeroCharge, executor, cache);
  if (!compteCharge) compteCharge = await getCompteByNumero(entrepriseId, accountCode(settings, 'autresChargesExternes'), executor, cache);
  const compteTresorerie = await resolveCompteTresorerie({
    entrepriseId, modePaiement, compteBancaireId, executor, cache, settings,
  });

  if (!compteCharge || !compteTresorerie) {
    throw new Error('Les comptes de charge et de trésorerie doivent être configurés avant d’enregistrer cette dépense.');
  }

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: dateDepense,
    libelle: `Dépense Lite - ${description}`,
    numeroPiece: reference,
    lignes: [
      { compteComptableId: compteCharge.id, debit: montant, credit: 0, libelle: description },
      { compteComptableId: compteTresorerie.id, debit: 0, credit: montant, libelle: description }
    ],
    // Les dépenses Lite sont approuvées à la création : elles sont validées
    // comme les ventes (sinon l'état de résultat reste « provisoire » sans
    // aucun parcours de validation dans Lite).
    valide: true,
    executor,
    cache
  });
}

export async function createEcriturePaiementImpot(params) {
  const {
    entrepriseId,
    reference,
    datePaiement,
    typeImpot,
    montant,
    periode,
    modePaiement = 'virement',
    compteBancaireId = null,
    // Exécuteur (transaction du seed démo) et cache — sans eux,
    // l'écriture sortait de la transaction (même correctif que
    // createEcritureFactureAchat, 3 déc. 2026).
    executor = db,
    cache = null,
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  // Pour TVA : débiter le compte « TVA due » configuré (défaut 4434)
  // pour solder la dette fiscale. Pour les autres impôts : le compte
  // « État — impôts et taxes » configuré (défaut 44).
  const settings = await loadAccountingSettings(entrepriseId, executor, cache);
  const compteImpot = await getCompteByNumero(
    entrepriseId,
    accountCode(settings, typeImpot === 'tva' ? 'tvaDue' : 'etatImpots'),
    executor,
    cache,
  );

  const compteTresorerie = await resolveCompteTresorerie({
    entrepriseId, modePaiement, compteBancaireId, executor, cache, settings,
  });

  const ecrituresLignes = [];

  if (compteImpot) {
    ecrituresLignes.push({
      compteComptableId: compteImpot.id,
      debit: montant,
      credit: 0,
      libelle: `Paiement ${typeImpot.toUpperCase()} ${periode}`
    });
  }

  if (compteTresorerie) {
    ecrituresLignes.push({
      compteComptableId: compteTresorerie.id,
      debit: 0,
      credit: montant,
      libelle: `Règlement impôt ${typeImpot.toUpperCase()}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement impôt');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Paiement ${typeImpot.toUpperCase()} - ${periode}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: false,
    executor,
    cache,
  });
}

export default {
  JOURNAL_CODES,
  COMPTES_SYSCOHADA,
  getOrCreateJournal,
  getCompteByNumero,
  createEcritureComptable,
  createEcritureReception,
  createEcritureFactureAchat,
  createEcritureFactureVente,
  createEcriturePaiementFournisseur,
  createEcriturePaiementClient,
  createEcritureDepense,
  createEcritureChargeNoteFraisLite,
  createEcriturePaiementImpot
};
