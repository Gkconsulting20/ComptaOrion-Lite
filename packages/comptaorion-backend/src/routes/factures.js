import express from 'express';
import { db } from '../db.js';
import { factures, factureItems, paiements, clients, produits, ecritures, lignesEcritures, journaux, comptesComptables, entreprises, liteIdempotency } from '../schema.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import emailService from '../services/emailService.js';
import { createEcritureFactureVente, createEcriturePaiementClient } from '../services/comptabiliteService.js';
import { enregistrerEncaissementTresorerie, assertTreasuryBehavior } from '../services/tresorerieService.js';
import { calculateEarlyPaymentDiscount } from '../services/liteAccountingRules.js';
import { claimIdempotentOperation } from '../middleware/idempotency.js';
import { tauxTvaEntreprise, calculerTva } from '../utils/tva.js';
import { isValidIsoDate, resolveOperationDate, resolveUpdatedDate, todayIso } from '../utils/operationDate.js';

const router = express.Router();

/**
 * Génère le prochain numéro de facture
 */
async function genererNumeroFacture(entrepriseId, dateFacture) {
  // Le numéro suit l'année de la date de facture choisie (reprise d'un
  // exercice passé), pas l'année du jour de saisie.
  const annee = Number(String(dateFacture || todayIso()).slice(0, 4));
  // Tri par NUMÉRO (et non par createdAt) : plusieurs factures créées
  // dans la même transaction partagent le même createdAt — l'ordre
  // serait alors arbitraire et le numéro suivant pouvait déjà exister
  // (collision 23505, 500 sur lite-sale dans la démo). Les séquences
  // sont sur 4 chiffres, l'ordre lexicographique donne le plus grand.
  const [lastFacture] = await db
    .select({ numeroFacture: factures.numeroFacture })
    .from(factures)
    .where(and(
      eq(factures.entrepriseId, entrepriseId),
      sql`EXTRACT(YEAR FROM ${factures.dateFacture}::date) = ${annee}`
    ))
    .orderBy(desc(factures.numeroFacture))
    .limit(1);

  let numero = 1;
  if (lastFacture?.numeroFacture) {
    const match = lastFacture.numeroFacture.match(/FACT-(\d{4})-(?:\d+-)?(\d+)$/);
    if (match) {
      numero = parseInt(match[2]) + 1;
    }
  }

  return `FACT-${annee}-${numero.toString().padStart(4, '0')}`;
}

/**
 * GET /api/factures
 * Récupère la liste de toutes les factures
 */
router.get('/', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    const [facturesList, [{ count }]] = await Promise.all([
      db
      .select({
        facture: factures,
        client: {
          id: clients.id,
          nom: clients.nom,
          email: clients.email,
          telephone: clients.telephone,
        }
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(eq(factures.entrepriseId, req.entrepriseId))
      .orderBy(desc(factures.createdAt))
      .limit(limit)
        .offset(offset),
      db
      .select({ count: sql`COUNT(*)::int` })
      .from(factures)
        .where(eq(factures.entrepriseId, req.entrepriseId)),
    ]);

    res.json({
      success: true,
      count: facturesList.length,
      total: count,
      page,
      totalPages: Math.ceil(count / limit),
      data: facturesList,
    });
  } catch (error) {
    console.error('Erreur GET /api/factures:', error);
    res.status(error.status || 500).json({
      success: false,
      message: 'Erreur lors de la récupération des factures',
      error: error.message,
    });
  }
});

// Totaux légers du jour, calculés côté serveur pour inclure les paiements
// partiels reçus sur d'anciennes factures.
router.get('/lite-day', async (req, res) => {
  const date = String(req.query.date || new Date().toISOString().slice(0, 10));
  if (!isValidIsoDate(date)) {
    return res.status(400).json({ success: false, message: 'Date invalide' });
  }

  try {
    const [[company], [sales], [payments]] = await Promise.all([
      db
        .select({ tauxTva: entreprises.tauxTva })
        .from(entreprises)
        .where(eq(entreprises.id, req.entrepriseId))
        .limit(1),
      db
      .select({
        total: sql`COALESCE(SUM(${factures.totalTTC}), 0)`,
        count: sql`COUNT(*)::int`,
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        eq(factures.dateFacture, date),
        sql`${factures.statut} <> 'annulee'`
      )),
      db
      .select({
        total: sql`COALESCE(SUM(${paiements.montant}), 0)`,
        count: sql`COUNT(*)::int`,
      })
      .from(paiements)
      .where(and(
        eq(paiements.entrepriseId, req.entrepriseId),
        eq(paiements.datePaiement, date)
      )),
    ]);

    return res.json({
      success: true,
      data: {
        date,
        ventes: Number(sales?.total || 0),
        nombreVentes: Number(sales?.count || 0),
        encaissements: Number(payments?.total || 0),
        nombrePaiements: Number(payments?.count || 0),
        tauxTva: Number(company?.tauxTva ?? 18),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Erreur lors du calcul des totaux du jour' });
  }
});

// Vente rapide Lite (services uniquement) : facture et paiement dans une
// seule transaction. Aucun mouvement de stock : les lignes sont des
// prestations, sans quantité en stock ni coût (CMUP retiré).
router.post('/lite-sale', async (req, res) => {
  try {
    const { clientId, newClient, dateFacture, dateEcheance, notes, items, paiement } = req.body;
    const hasNewClient = newClient && typeof newClient === 'object';
    if ((!Number.isInteger(Number(clientId)) && !hasNewClient) || (hasNewClient && (!String(newClient.nom || '').trim() || !String(newClient.telephone || '').trim())) || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Client et au moins un article sont obligatoires' });
    }
    const normalized = items.map((item) => ({
      produitId: item.produitId ? Number(item.produitId) : null,
      description: String(item.description || '').trim(),
      quantite: Number(item.quantite),
      prixUnitaire: Number(item.prixUnitaire),
      remise: Number(item.remise || 0),
    }));
    if (normalized.some((i) => !i.description || !Number.isFinite(i.quantite) || i.quantite <= 0 || !Number.isFinite(i.prixUnitaire) || i.prixUnitaire < 0 || !Number.isFinite(i.remise) || i.remise < 0 || i.remise > 100)) {
      return res.status(400).json({ success: false, message: 'Article, quantité et prix doivent être valides' });
    }
    // Dates choisies par l'utilisateur (défaut : jour de saisie),
    // validées et conservées telles quelles partout (facture,
    // paiement, écritures, trésorerie).
    const dateFactureChoisie = resolveOperationDate(dateFacture, 'La date de la facture');
    const dateEcheanceChoisie = resolveOperationDate(dateEcheance, "La date d'échéance", { nullable: true });
    const datePaiementChoisie = paiement?.montant > 0 || paiement?.datePaiement
      ? resolveOperationDate(paiement?.datePaiement, 'La date du paiement')
      : null;

    const result = await db.transaction(async (tx) => {
      const idempotency = await claimIdempotentOperation({
        entrepriseId: req.entrepriseId,
        idempotencyKey: req.idempotencyKey,
        insertClaim: async () => {
          const [claim] = await tx.insert(liteIdempotency).values({
            entrepriseId: req.entrepriseId,
            idempotencyKey: req.idempotencyKey,
          }).onConflictDoNothing().returning();
          return claim;
        },
        findByKey: async () => {
          const [existing] = await tx.select().from(liteIdempotency)
            .where(eq(liteIdempotency.idempotencyKey, req.idempotencyKey))
            .limit(1);
          return existing;
        },
      });
      if (idempotency.replay) return idempotency;
      let client;
      if (hasNewClient) {
        // Création du client depuis une vente : on conserve aussi les
        // termes de paiement et les coordonnées s'ils sont fournis
        // (restructuration Lite, 3 déc. 2026 : création client AVEC
        // termes de paiement).
        [client] = await tx.insert(clients).values({
          entrepriseId: req.entrepriseId,
          nom: String(newClient.nom).trim(),
          telephone: String(newClient.telephone).trim(),
          type: 'particulier',
          email: newClient.email ? String(newClient.email).trim() : null,
          adresse: newClient.adresse ? String(newClient.adresse).trim() : null,
          ville: newClient.ville ? String(newClient.ville).trim() : null,
          delaiPaiement: Number.isInteger(Number(newClient.delaiPaiement)) ? Number(newClient.delaiPaiement) : 30
        }).returning();
      } else {
        [client] = await tx.select().from(clients).where(and(eq(clients.id, Number(clientId)), eq(clients.entrepriseId, req.entrepriseId))).limit(1);
        if (!client) throw Object.assign(new Error('Client non trouvé'), { status: 404 });
      }
      const effectiveClientId = client.id;
      const productIds = [...new Set(normalized.filter(i => i.produitId).map(i => i.produitId))].sort((a, b) => a - b);
      for (const id of productIds) {
        await tx.execute(sql`SELECT id FROM produits WHERE id = ${id} AND entreprise_id = ${req.entrepriseId} FOR UPDATE`);
        const [product] = await tx.select().from(produits).where(and(eq(produits.id, id), eq(produits.entrepriseId, req.entrepriseId))).limit(1);
        if (!product) throw Object.assign(new Error('Produit non trouvé ou non autorisé'), { status: 400 });
      }
      // Services uniquement : aucune vérification de stock, aucun
      // décrément, aucun coût des ventes (CMUP) — les lignes sont des
      // prestations, leur quantité est une quantité facturée (heures,
      // séances…), pas un prélèvement sur un stock.
      const [company] = await tx.select({ tauxTva: entreprises.tauxTva }).from(entreprises).where(eq(entreprises.id, req.entrepriseId)).limit(1);
      await tx.execute(sql`SELECT id FROM entreprises WHERE id = ${req.entrepriseId} FOR UPDATE`);
      const totalHT = normalized.reduce((sum, i) => sum + i.quantite * i.prixUnitaire * (1 - i.remise / 100), 0);
      const totalTVA = totalHT * (Number(company?.tauxTva ?? 18) / 100);
      const totalTTC = totalHT + totalTVA;
      const anneeFacture = dateFactureChoisie.slice(0, 4);
      const [last] = await tx.select({ numeroFacture: factures.numeroFacture }).from(factures)
        .where(and(eq(factures.entrepriseId, req.entrepriseId), sql`${factures.numeroFacture} LIKE ${`FACT-${anneeFacture}-${req.entrepriseId}-%`}`))
        .orderBy(desc(factures.numeroFacture)).limit(1);
      const match = last?.numeroFacture?.match(/FACT-(\d{4})-(?:\d+-)?(\d+)$/);
      const numeroFacture = `FACT-${anneeFacture}-${req.entrepriseId}-${String(match ? Number(match[2]) + 1 : 1).padStart(4, '0')}`;
      const requestedPayment = Number(paiement?.montant || 0);
      if (!Number.isFinite(requestedPayment) || requestedPayment < 0 || requestedPayment > totalTTC + 0.01) {
        throw Object.assign(new Error('Le paiement initial est invalide'), { status: 400 });
      }
      // Réglage « exiger un compte bancaire » : refusé AVANT toute
      // écriture si le paiement initial est un virement / mobile /
      // carte sans compte désigné (défaut : avertissement seulement).
      if (requestedPayment > 0) {
        await assertTreasuryBehavior({
          entrepriseId: req.entrepriseId,
          montant: requestedPayment,
          modePaiement: paiement?.modePaiement || 'especes',
          compteBancaireId: paiement?.compteBancaireId ? Number(paiement.compteBancaireId) : null,
          direction: 'encaissement',
          executor: tx,
        });
      }
      const status = requestedPayment >= totalTTC - 0.01 ? 'payee' : 'envoyee';
      const [invoice] = await tx.insert(factures).values({
        entrepriseId: req.entrepriseId, numeroFacture, clientId: effectiveClientId, statut: status,
        dateFacture: dateFactureChoisie, dateEcheance: dateEcheanceChoisie,
        totalHT: totalHT.toFixed(2), totalTVA: totalTVA.toFixed(2), totalTTC: totalTTC.toFixed(2),
        montantPaye: requestedPayment.toFixed(2), soldeRestant: Math.max(0, totalTTC - requestedPayment).toFixed(2),
        notes: notes || null, userId: req.user.id,
      }).returning();
      const itemRows = normalized.map(i => ({ entrepriseId: req.entrepriseId, factureId: invoice.id, produitId: i.produitId, description: i.description, quantite: i.quantite.toString(), prixUnitaire: i.prixUnitaire.toFixed(2), remise: i.remise.toFixed(2), totalLigne: (i.quantite * i.prixUnitaire * (1 - i.remise / 100)).toFixed(2) }));
      await tx.insert(factureItems).values(itemRows);
      let payment = null;
      if (requestedPayment > 0) {
        [payment] = await tx.insert(paiements).values({ entrepriseId: req.entrepriseId, factureId: invoice.id, clientId: effectiveClientId, montant: requestedPayment.toFixed(2), modePaiement: paiement?.modePaiement || 'especes', reference: paiement?.reference || null, datePaiement: datePaiementChoisie, notes: paiement?.notes || null, userId: req.user.id }).returning();
      }
      await createEcritureFactureVente({
        entrepriseId: req.entrepriseId,
        numeroFacture,
        dateFacture: dateFactureChoisie,
        clientNom: client.nom || 'Client',
        clientCompteId: client.compteComptableId,
        totalHT,
        totalTVA,
        totalTTC,
        valide: true,
        executor: tx,
      });
      // Services uniquement : pas d'écriture de coût des ventes (CMUP,
      // comptes 31/601 retirés) — la vente ne crédite que le compte de
      // produits (compte de ventes configuré, défaut 701) via
      // createEcritureFactureVente.
      let mouvementTresorerie = null;
      if (payment) {
        await createEcriturePaiementClient({
          entrepriseId: req.entrepriseId,
          reference: payment.reference || `PAI-${payment.id}`,
          datePaiement: payment.datePaiement,
          clientNom: client.nom || 'Client',
          clientCompteId: client.compteComptableId,
          montant: requestedPayment,
          // Mode réel : un chèque doit passer par le compte « chèques
          // à encaisser » configuré (défaut 513), pas par la banque.
          modePaiement: payment.modePaiement,
          compteBancaireId: paiement?.compteBancaireId ? Number(paiement.compteBancaireId) : null,
          executor: tx,
        });
        // L'encaissement alimente la trésorerie : espèces → compte
        // « Caisse » (créé si besoin), compte désigné sinon. Avant,
        // la vente comptant n'écrivait jamais dans
        // transactions_tresorerie (module Trésorerie vide malgré les
        // encaissements — exercice 2026).
        mouvementTresorerie = await enregistrerEncaissementTresorerie({
          entrepriseId: req.entrepriseId,
          montant: requestedPayment,
          dateTransaction: payment.datePaiement,
          reference: payment.reference || `PAI-${payment.id}`,
          numeroPiece: numeroFacture,
          modePaiement: payment.modePaiement,
          compteBancaireId: paiement?.compteBancaireId ? Number(paiement.compteBancaireId) : null,
          description: `Paiement facture ${numeroFacture}`,
          categorie: 'Vente',
          tiersNom: client.nom || null,
          userId: req.user.id,
          executor: tx,
        });
      }
      // Bug E (comme POST /:id/paiement) : virement / mobile money /
      // carte sans compte désigné n'écrivent aucun mouvement de
      // trésorerie — signalé dans la réponse au lieu d'être silencieux.
      const avertissementTresorerie = payment && !mouvementTresorerie
        && payment.modePaiement !== 'cheque'
        && !paiement?.compteBancaireId
        ? 'Aucun mouvement de trésorerie enregistré : aucun compte bancaire désigné pour ce paiement (virement / mobile money / carte). Rattachez le paiement au bon compte dans Trésorerie.'
        : null;
      const body = { success: true, message: 'Vente Lite enregistrée', data: { ...invoice, client, items: itemRows, paiement: payment }, tresorerie: { mouvement: Boolean(mouvementTresorerie), avertissement: avertissementTresorerie } };
      if (req.idempotencyKey) await tx.update(liteIdempotency).set({ status: 'completed', responseStatus: 201, responseBody: body, updatedAt: new Date() }).where(and(eq(liteIdempotency.entrepriseId, req.entrepriseId), eq(liteIdempotency.idempotencyKey, req.idempotencyKey)));
      return { body, status: 201 };
    });
    if (result.replay) return res.status(result.status).json(result.body);
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Erreur POST /api/factures/lite-sale:', error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Erreur lors de l’enregistrement de la vente' });
  }
});

/**
 * GET /api/factures/:id
 * Récupère une facture spécifique avec ses lignes et paiements
 */
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const [factureData] = await db
      .select({
        facture: factures,
        client: clients,
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!factureData) {
      return res.status(404).json({
        success: false,
        message: 'Facture non trouvée',
      });
    }

    const items = await db
      .select()
      .from(factureItems)
      .where(eq(factureItems.factureId, parseInt(id)));

    const paiementsList = await db
      .select()
      .from(paiements)
      .where(eq(paiements.factureId, parseInt(id)))
      .orderBy(desc(paiements.datePaiement));

    res.json({
      success: true,
      data: {
        ...factureData.facture,
        client: factureData.client,
        items,
        paiements: paiementsList,
      },
    });
  } catch (error) {
    console.error('Erreur GET /api/factures/:id:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération de la facture',
      error: error.message,
    });
  }
});

/**
 * POST /api/factures
 * Crée une nouvelle facture
 */
router.post('/', async (req, res) => {
  try {
    const {
      clientId,
      dateFacture,
      dateEcheance,
      notes,
      items,
    } = req.body;

    // Validation
    if (!clientId || !items || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Client et au moins un article sont obligatoires',
      });
    }
    const dateFactureChoisie = resolveOperationDate(dateFacture, 'La date de la facture');
    const dateEcheanceChoisie = resolveOperationDate(dateEcheance, "La date d'échéance", { nullable: true });
    const [ownedClient] = await db.select({ id: clients.id }).from(clients)
      .where(and(eq(clients.id, parseInt(clientId)), eq(clients.entrepriseId, req.entrepriseId))).limit(1);
    if (!ownedClient) return res.status(400).json({ success: false, message: 'Client non trouvé ou non autorisé' });
    const productIds = [...new Set(items.filter(item => item.produitId).map(item => parseInt(item.produitId)))];
    if (productIds.some(id => !Number.isInteger(id) || id <= 0)) {
      return res.status(400).json({ success: false, message: 'Produit invalide' });
    }
    for (const productId of productIds) {
      const [ownedProduct] = await db.select({ id: produits.id }).from(produits)
        .where(and(eq(produits.id, productId), eq(produits.entrepriseId, req.entrepriseId))).limit(1);
      if (!ownedProduct) return res.status(400).json({ success: false, message: 'Produit non trouvé ou non autorisé' });
    }
    if (items.some(item => !Number.isFinite(Number(item.quantite)) || Number(item.quantite) <= 0 || !Number.isFinite(Number(item.prixUnitaire)) || Number(item.prixUnitaire) < 0)) {
      return res.status(400).json({ success: false, message: 'Quantité et prix doivent être valides' });
    }

    // Bug A : une ligne sans description faisait échouer l'insertion
    // (facture_items.description NOT NULL) APRÈS l'insertion de
    // l'en-tête — 500 + facture orpheline sans lignes, comptée dans le
    // solde client. La description est donc validée ici, et la création
    // est transactionnelle (voir plus bas) : pas de facture sans lignes.
    if (items.some(item => !String(item.description || '').trim())) {
      return res.status(400).json({ success: false, message: 'La description de chaque ligne est obligatoire' });
    }

    // Calculer les totaux
    let totalHT = 0;
    items.forEach(item => {
      const totalLigne = parseFloat(item.quantite) * parseFloat(item.prixUnitaire);
      const remise = parseFloat(item.remise || 0);
      const totalApresRemise = totalLigne * (1 - remise / 100);
      totalHT += totalApresRemise;
    });

    // Récupérer le taux TVA
    const [entreprise] = await db
      .select({ tauxTva: sql`taux_tva` })
      .from(sql`entreprises`)
      .where(sql`id = ${req.entrepriseId}`);

    // Taux de l'entreprise (0 % valide : ne pas utiliser `|| 18`, 0 est falsy).
    const tauxTva = tauxTvaEntreprise(entreprise);
    const totalTVA = calculerTva(totalHT, tauxTva);
    const totalTTC = totalHT + totalTVA;

    // Générer le numéro de facture
    const numeroFacture = await genererNumeroFacture(req.entrepriseId, dateFactureChoisie);

    // Créer la facture — transactionnelle (bug A) : en-tête + lignes +
    // écriture comptable dans la même transaction. Si l'insertion des
    // lignes échoue, l'en-tête est annulé : plus de facture orpheline.
    const newFacture = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(factures)
        .values({
          entrepriseId: req.entrepriseId,
          numeroFacture,
          clientId: parseInt(clientId),
          statut: 'envoyee',
          dateFacture: dateFactureChoisie,
          dateEcheance: dateEcheanceChoisie,
          totalHT: totalHT.toFixed(2),
          totalTVA: totalTVA.toFixed(2),
          totalTTC: totalTTC.toFixed(2),
          montantPaye: '0',
          soldeRestant: totalTTC.toFixed(2),
          notes: notes || null,
          userId: req.user.id,
        })
        .returning();

      // Créer les lignes de facture
      const factureItemsData = items.map(item => {
        const totalLigne = parseFloat(item.quantite) * parseFloat(item.prixUnitaire);
        const remise = parseFloat(item.remise || 0);
        const totalApresRemise = totalLigne * (1 - remise / 100);

        return {
          entrepriseId: req.entrepriseId,
          factureId: created.id,
          produitId: item.produitId || null,
          description: item.description,
          quantite: item.quantite,
          prixUnitaire: item.prixUnitaire,
          remise: item.remise || '0',
          totalLigne: totalApresRemise.toFixed(2),
        };
      });

      await tx.insert(factureItems).values(factureItemsData);

      // Impact automatique sur COMPTABILITÉ - Journal des Ventes
      // Débit : compte clients configuré (défaut 411) — Crédit :
      // compte de ventes configuré (défaut 701) + TVA collectée
      // configurée (défaut 443).
      const clientData = await tx.select().from(clients).where(and(eq(clients.id, parseInt(clientId)), eq(clients.entrepriseId, req.entrepriseId))).limit(1);
        const clientInfo = clientData[0] || {};
        
        await createEcritureFactureVente({
          entrepriseId: req.entrepriseId,
          numeroFacture,
          dateFacture: dateFactureChoisie,
          clientNom: clientInfo.nom || 'Client',
          clientCompteId: clientInfo.compteComptableId,
          totalHT,
          totalTVA,
          totalTTC,
          valide: true,
          executor: tx,
        });

      return created;
    });

    res.status(201).json({
      success: true,
      message: 'Facture enregistrée et comptabilisée',
      data: newFacture,
    });
  } catch (error) {
    console.error('Erreur POST /api/factures:', error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Erreur lors de la création de la facture',
      error: error.message,
    });
  }
});

/**
 * POST /api/factures/:id/paiement
 * Enregistre un paiement pour une facture
 * Impact automatique sur comptabilité et trésorerie
 */
router.post('/:id/paiement', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      montant,
      modePaiement, // mobile_money, carte_bancaire, virement, especes
      reference,
      datePaiement,
      compteBancaireId,
      notes,
      numeroCheque,
      banqueCheque,
    } = req.body;

    // Validation
    const montantValide = Number(montant);
    if (!Number.isFinite(montantValide) || montantValide <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Le montant du paiement doit être positif',
      });
    }

    const modesPaiementAutorises = new Set(['especes', 'virement', 'mobile_money', 'carte_bancaire', 'cheque']);
    if (!modesPaiementAutorises.has(modePaiement)) {
      return res.status(400).json({
        success: false,
        message: 'Le mode de paiement est invalide',
      });
    }

    if (modePaiement === 'cheque' && !String(numeroCheque || '').trim()) {
      return res.status(400).json({ success: false, message: 'Le numéro du chèque est obligatoire' });
    }
    const jour = resolveOperationDate(datePaiement, 'La date du paiement');

    const result = await db.transaction(async (tx) => {
      const factureId = Number(id);
      await tx.execute(sql`SELECT id FROM factures
        WHERE id = ${factureId} AND entreprise_id = ${req.entrepriseId}
        FOR UPDATE`);
      const [factureData] = await tx.select().from(factures)
        .where(and(eq(factures.id, factureId), eq(factures.entrepriseId, req.entrepriseId)))
        .limit(1);
      if (!factureData) throw Object.assign(new Error('Facture non trouvée'), { status: 404 });

      const montantPaiement = Math.round(montantValide * 100) / 100;
      const soldeRestant = Number(factureData.soldeRestant || 0);
      if (montantPaiement > soldeRestant + 0.01) {
        throw Object.assign(new Error(`Le montant du paiement ne peut pas dépasser le solde restant (${soldeRestant} XOF)`), { status: 400 });
      }

      const [clientInfo] = await tx.select().from(clients).where(and(
        eq(clients.id, factureData.clientId),
        eq(clients.entrepriseId, req.entrepriseId),
      )).limit(1);
      const discount = calculateEarlyPaymentDiscount({
        balance: soldeRestant,
        paymentAmount: montantPaiement,
        invoiceDate: String(factureData.dateFacture || '').slice(0, 10),
        paymentDate: String(jour),
        percentage: clientInfo?.escomptePourcentage,
        discountDays: clientInfo?.escompteDelaiJours,
      });
      const escompteMontant = discount.discountAmount;
      const montantRegle = discount.settledAmount;
      if (montantRegle > soldeRestant + 0.01) {
        throw Object.assign(new Error('Le règlement et l’escompte dépassent le solde dû'), { status: 400 });
      }
      // Réglage « exiger un compte bancaire » : refusé avant écriture
      // (défaut : avertissement seulement, comportement historique).
      await assertTreasuryBehavior({
        entrepriseId: req.entrepriseId,
        montant: montantPaiement,
        modePaiement,
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null,
        direction: 'encaissement',
        executor: tx,
      });
      const [newPaiement] = await tx.insert(paiements).values({
        entrepriseId: req.entrepriseId,
        factureId,
        clientId: factureData.clientId,
        montant: montantPaiement.toFixed(2),
        escompteMontant: escompteMontant.toFixed(2),
        modePaiement,
        numeroCheque: modePaiement === 'cheque' ? String(numeroCheque).trim().slice(0, 100) : null,
        banqueCheque: modePaiement === 'cheque' && banqueCheque ? String(banqueCheque).trim().slice(0, 255) : null,
        statutCheque: modePaiement === 'cheque' ? 'a_deposer' : null,
        reference: reference || null,
        datePaiement: jour,
        notes: notes || null,
        userId: req.user.id,
      }).returning();

      const nouveauMontantPaye = Number(factureData.montantPaye || 0) + montantRegle;
      const nouveauSoldeRestant = Math.max(0, soldeRestant - montantRegle);
      const nouveauStatut = nouveauSoldeRestant <= 0.01 ? 'payee' : 'envoyee';
      await tx.update(factures).set({
        montantPaye: nouveauMontantPaye.toFixed(2),
        soldeRestant: nouveauSoldeRestant.toFixed(2),
        statut: nouveauStatut,
        updatedAt: new Date(),
      }).where(and(eq(factures.id, factureId), eq(factures.entrepriseId, req.entrepriseId)));

      // Tout encaissement alimente la trésorerie : espèces → compte
      // « Caisse » (créé si besoin), compte désigné sinon. Avant, rien
      // n'était écrit sans compteBancaireId (exercice 2026 : 4
      // encaissements en espèces, 0 ligne en trésorerie). Un reçu de
      // chèque crédite le compte client immédiatement, mais n'augmente
      // le solde bancaire qu'au moment où le dépôt est enregistré.
      const mouvementTresorerie = await enregistrerEncaissementTresorerie({
        entrepriseId: req.entrepriseId,
        montant: montantPaiement,
        dateTransaction: jour,
        reference: reference || `PAI-${newPaiement.id}`,
        numeroPiece: factureData.numeroFacture,
        modePaiement,
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null,
        description: `Paiement facture ${factureData.numeroFacture}`,
        categorie: 'Vente',
        tiersNom: clientInfo?.nom || null,
        userId: req.user.id,
        executor: tx,
      });
      // Bug E : virement / mobile money / carte sans compte désigné
      // n'écrivent AUCUN mouvement de trésorerie (par conception : on
      // n'invente pas de compte). Ce n'était pas signalé — le paiement
      // semblait enregistré normalement. Le front affiche désormais
      // l'avertissement (champ `tresorerie` de la réponse).
      const avertissementTresorerie = !mouvementTresorerie
        && modePaiement !== 'cheque'
        && !compteBancaireId
        ? 'Aucun mouvement de trésorerie enregistré : aucun compte bancaire désigné pour ce paiement (virement / mobile money / carte). Rattachez le paiement au bon compte dans Trésorerie.'
        : null;

      const entry = await createEcriturePaiementClient({
        entrepriseId: req.entrepriseId,
        reference: reference || `PAI-${newPaiement.id}`,
        datePaiement: jour,
        clientNom: clientInfo?.nom || 'Client',
        clientCompteId: clientInfo?.compteComptableId,
        montant: montantPaiement,
        escompteMontant,
        modePaiement,
        compteBancaireId: compteBancaireId ? Number(compteBancaireId) : null,
        executor: tx,
      });
      if (!entry) throw new Error('Écriture comptable du paiement non générée; le paiement a été annulé');
      return {
        paiement: newPaiement,
        escompteMontant,
        escompteApplique: discount.discountApplied,
        tresorerie: {
          mouvement: Boolean(mouvementTresorerie),
          avertissement: avertissementTresorerie,
        },
        facture: {
          montantPaye: nouveauMontantPaye.toFixed(2),
          soldeRestant: nouveauSoldeRestant.toFixed(2),
          statut: nouveauStatut,
        },
      };
    });

    res.status(201).json({
      success: true,
      message: 'Paiement enregistré avec succès',
      data: result,
      tresorerie: result.tresorerie,
    });
  } catch (error) {
    console.error('Erreur POST /api/factures/:id/paiement:', error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Erreur lors de l\'enregistrement du paiement',
      error: error.message,
    });
  }
});

/**
 * PUT /api/factures/:id
 * Met à jour une facture
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      statut,
      dateFacture,
      dateEcheance,
      notes,
      items,
    } = req.body;

    // Vérifier que la facture existe
    const [existingFacture] = await db
      .select()
      .from(factures)
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!existingFacture) {
      return res.status(404).json({
        success: false,
        message: 'Facture non trouvée',
      });
    }

    let updateData = {
      updatedAt: new Date(),
    };

    if (statut !== undefined) updateData.statut = statut;
    if (dateFacture !== undefined) updateData.dateFacture = resolveUpdatedDate(dateFacture, 'La date de la facture');
    if (dateEcheance !== undefined) updateData.dateEcheance = resolveUpdatedDate(dateEcheance, "La date d'échéance", { nullable: true });
    if (notes !== undefined) updateData.notes = notes;

    // Si les items sont fournis, recalculer les totaux
    if (items && items.length > 0) {
      const itemProductIds = [...new Set(items.filter(item => item.produitId).map(item => parseInt(item.produitId)))];
      for (const productId of itemProductIds) {
        const [ownedProduct] = await db.select({ id: produits.id }).from(produits)
          .where(and(eq(produits.id, productId), eq(produits.entrepriseId, req.entrepriseId))).limit(1);
        if (!ownedProduct) return res.status(400).json({ success: false, message: 'Produit non trouvé ou non autorisé' });
      }
      // Supprimer les anciennes lignes
      await db
        .delete(factureItems)
        .where(eq(factureItems.factureId, parseInt(id)));

      // Calculer les nouveaux totaux
      let totalHT = 0;
      items.forEach(item => {
        const totalLigne = parseFloat(item.quantite) * parseFloat(item.prixUnitaire);
        const remise = parseFloat(item.remise || 0);
        const totalApresRemise = totalLigne * (1 - remise / 100);
        totalHT += totalApresRemise;
      });

      const [entreprise] = await db
        .select({ tauxTva: sql`taux_tva` })
        .from(sql`entreprises`)
        .where(sql`id = ${req.entrepriseId}`);

      // Taux de l'entreprise (0 % valide : ne pas utiliser `|| 18`, 0 est falsy).
      const tauxTva = tauxTvaEntreprise(entreprise);
      const totalTVA = calculerTva(totalHT, tauxTva);
      const totalTTC = totalHT + totalTVA;

      updateData.totalHT = totalHT.toFixed(2);
      updateData.totalTVA = totalTVA.toFixed(2);
      updateData.totalTTC = totalTTC.toFixed(2);
      updateData.soldeRestant = (totalTTC - parseFloat(existingFacture.montantPaye)).toFixed(2);

      // Créer les nouvelles lignes
      const newItemsData = items.map(item => {
        const totalLigne = parseFloat(item.quantite) * parseFloat(item.prixUnitaire);
        const remise = parseFloat(item.remise || 0);
        const totalApresRemise = totalLigne * (1 - remise / 100);

        return {
          entrepriseId: req.entrepriseId,
          factureId: parseInt(id),
          produitId: item.produitId || null,
          description: item.description,
          quantite: item.quantite,
          prixUnitaire: item.prixUnitaire,
          remise: item.remise || '0',
          totalLigne: totalApresRemise.toFixed(2),
        };
      });

      await db.insert(factureItems).values(newItemsData);
    }

    // Mettre à jour la facture
    const [updatedFacture] = await db
      .update(factures)
      .set(updateData)
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ))
      .returning();

    // Services uniquement : la mise à jour d'une facture ne touche plus
    // au stock (retrait de l'« intégration stock automatique » :
    // mouvements SORTIE + décrément des quantités à l'envoi / au paiement).

    res.json({
      success: true,
      message: 'Facture mise à jour avec succès',
      data: updatedFacture,
    });
  } catch (error) {
    console.error('Erreur PUT /api/factures/:id:', error);
    res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Erreur lors de la mise à jour de la facture',
      error: error.message,
    });
  }
});

/**
 * DELETE /api/factures/:id
 * Supprime une facture
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Vérifier que la facture existe
    const [existingFacture] = await db
      .select()
      .from(factures)
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!existingFacture) {
      return res.status(404).json({
        success: false,
        message: 'Facture non trouvée',
      });
    }

    // Vérifier qu'il n'y a pas de paiements
    const [paiement] = await db
      .select()
      .from(paiements)
      .where(eq(paiements.factureId, parseInt(id)))
      .limit(1);

    if (paiement) {
      return res.status(400).json({
        success: false,
        message: 'Impossible de supprimer une facture qui a des paiements enregistrés',
      });
    }

    // Supprimer les lignes de facture
    await db
      .delete(factureItems)
      .where(eq(factureItems.factureId, parseInt(id)));

    // Supprimer la facture
    await db
      .delete(factures)
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ));

    res.json({
      success: true,
      message: 'Facture supprimée avec succès',
    });
  } catch (error) {
    console.error('Erreur DELETE /api/factures/:id:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la suppression de la facture',
      error: error.message,
    });
  }
});

/**
 * POST /api/factures/:id/send-email
 * Envoie une facture par email au client
 */
router.post('/:id/send-email', async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.userId;

    const [factureData] = await db
      .select({
        facture: factures,
        client: clients,
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.id, parseInt(id)),
        eq(factures.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!factureData) {
      return res.status(404).json({
        success: false,
        message: 'Facture non trouvée ou accès non autorisé',
      });
    }

    if (!factureData.client?.email) {
      return res.status(400).json({
        success: false,
        message: 'Le client n\'a pas d\'adresse email renseignée',
      });
    }

    // Démo : aucun e-mail sortant (facture, relance, invitation).
    const [entrepriseDemoCheck] = await db
      .select({ isDemo: entreprises.isDemo })
      .from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId))
      .limit(1);
    if (entrepriseDemoCheck?.isDemo) {
      return res.status(403).json({
        success: false,
        message: 'L’envoi d’e-mails est indisponible en démonstration',
      });
    }

    const [entrepriseData] = await db
      .select()
      .from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId))
      .limit(1);

    if (!entrepriseData) {
      return res.status(500).json({
        success: false,
        message: 'Données entreprise non disponibles',
      });
    }

    const result = await emailService.sendInvoiceEmail({
      facture: factureData.facture,
      client: factureData.client,
      entreprise: entrepriseData,
      pdfBase64: null,
      userId,
    });

    res.json(result);
  } catch (error) {
    console.error('Erreur POST /api/factures/:id/send-email:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de l\'envoi de l\'email',
      error: error.message,
    });
  }
});

/**
 * GET /api/factures/export/csv
 * Export CSV de toutes les factures
 */
router.get('/export/csv', async (req, res) => {
  try {
    const facturesList = await db
      .select({
        facture: factures,
        client: { nom: clients.nom }
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(eq(factures.entrepriseId, req.entrepriseId))
      .orderBy(desc(factures.createdAt));

    const csv = [
      'Numero;Client;Date;Echeance;Total HT;Total TTC;Paye;Solde;Statut',
      ...facturesList.map(f => 
        `${f.facture.numeroFacture || ''};${f.client?.nom || ''};${f.facture.dateFacture ? new Date(f.facture.dateFacture).toLocaleDateString('fr-FR') : ''};${f.facture.dateEcheance ? new Date(f.facture.dateEcheance).toLocaleDateString('fr-FR') : ''};${f.facture.totalHT || 0};${f.facture.totalTTC || 0};${f.facture.montantPaye || 0};${f.facture.soldeRestant || 0};${f.facture.statut || ''}`
      )
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=factures.csv');
    res.send('\uFEFF' + csv);
  } catch (error) {
    console.error('Erreur export factures:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
