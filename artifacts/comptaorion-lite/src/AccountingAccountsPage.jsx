import { useEffect, useMemo, useState } from 'react';
import api from './api.js';
import PaymentAnalysis from './PaymentAnalysis.jsx';

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const money = (value, currency) => `${Math.round(Number(value) || 0).toLocaleString('fr-FR')} ${currency}`;

function quoteDiscount(invoice, party, paymentDate = today()) {
  const rate = Number(party?.escomptePourcentage || 0);
  const days = Number(party?.escompteDelaiJours || 0);
  const balance = Number(invoice?.soldeRestant || 0);
  const invoiceDate = String(invoice?.dateFacture || '').slice(0, 10);
  if (!rate || !days || balance <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) return null;
  const start = new Date(`${invoiceDate}T00:00:00.000Z`);
  const cutoff = new Date(start.getTime() + days * 86400000);
  const now = new Date(`${paymentDate || today()}T00:00:00.000Z`);
  if (now < start || now > cutoff) return null;
  const discount = Math.round((balance * rate / 100 + Number.EPSILON) * 100) / 100;
  if (discount <= 0 || discount >= balance) return null;
  return { rate, days, discount, net: Math.round((balance - discount + Number.EPSILON) * 100) / 100, cutoff: cutoff.toISOString().slice(0, 10) };
}

// Compte client — onglet UNIQUE du module Client (fusion du 3 déc. 2026,
// Cap : l'ancien onglet « Comptes à recevoir » est fusionné ici).
// Liste des clients avec solde dû ; en ouvrant un client : son relevé
// (factures, paiements reçus, solde), bouton « Encaisser » (modale de
// paiement, 5 modes + chèque), relance WhatsApp, analyse des paiements.
// Conservés : escompte, note de débit, chèques à déposer.
// « Encaisser » est une action, jamais un nom d'onglet ou de section.
export default function AccountingAccountsPage({ clients = [], invoices = [], settings = {}, t = (fr) => fr, onChanged }) {
  const currency = settings.currency || 'XOF';
  const [section, setSection] = useState('clients');
  const [banks, setBanks] = useState([]);
  const [checks, setChecks] = useState([]);
  const [selectedThirdParty, setSelectedThirdParty] = useState('');
  const [ledger, setLedger] = useState(null);
  const [returnMessage, setReturnMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [depositBank, setDepositBank] = useState({});
  const [discountRate, setDiscountRate] = useState('0');
  const [discountDays, setDiscountDays] = useState('0');
  const [netDays, setNetDays] = useState('30');
  const [discountTermsMessage, setDiscountTermsMessage] = useState('');
  const [adjustmentAccounts, setAdjustmentAccounts] = useState([]);
  const [adjustmentInvoice, setAdjustmentInvoice] = useState('');
  const [adjustmentHT, setAdjustmentHT] = useState('');
  const [adjustmentVAT, setAdjustmentVAT] = useState('0');
  const [adjustmentAccountId, setAdjustmentAccountId] = useState('');
  const [adjustmentDate, setAdjustmentDate] = useState(today());
  const [adjustmentReason, setAdjustmentReason] = useState('');
  const [adjustmentMessage, setAdjustmentMessage] = useState('');
  const [ledgerRefresh, setLedgerRefresh] = useState(0);
  // Fusion « Compte client » : recherche, modale d'encaissement, analyse.
  const [q, setQ] = useState('');
  const [payInvoice, setPayInvoice] = useState(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMode, setPayMode] = useState('mobile_money');
  const [payChequeNumber, setPayChequeNumber] = useState('');
  const [payChequeBank, setPayChequeBank] = useState('');
  const [payMessage, setPayMessage] = useState('');
  const [payDate, setPayDate] = useState(today());
  const [depositDates, setDepositDates] = useState({});
  const [analysis, setAnalysis] = useState(null);

  const loadSupport = async () => {
    try {
      const [banksResult, checksResult] = await Promise.all([
        api.get('/comptes-bancaires-lite'),
        api.get('/cheques-clients'),
      ]);
      setBanks(banksResult.data || []);
      setChecks(checksResult.data || []);
    } catch (error) {
      setReturnMessage(error.message || t('Impossible de charger les données comptables.', 'Accounting data could not be loaded.'));
    }
  };

  useEffect(() => { loadSupport(); }, []);

  useEffect(() => {
    let active = true;
    setLedger(null);
    if (!selectedThirdParty) return undefined;
    api.get(`/clients/${selectedThirdParty}/compte`).then((result) => { if (active) setLedger(result.data); })
      .catch((error) => { if (active) setReturnMessage(error.message || t('Relevé indisponible.', 'Statement unavailable.')); });
    return () => { active = false; };
  }, [selectedThirdParty, section, ledgerRefresh]);

  const thirdParties = clients;
  const selectedThirdPartyRecord = thirdParties.find((item) => String(item.id) === String(selectedThirdParty));
  const invoiceLabel = (item) => `${item.numeroFacture || `#${item.id}`} · ${money(item.soldeRestant, currency)}`;
  const adjustmentInvoices = invoices;
  const selectedAdjustmentInvoice = adjustmentInvoices.find((item) => String(item.id) === String(adjustmentInvoice));

  // Solde dû par client (somme des soldes restants de ses factures).
  const soldeParClient = useMemo(() => {
    const map = {};
    invoices.forEach((item) => { const id = item.clientId || item.client?.id; if (id) map[id] = (map[id] || 0) + Number(item.soldeRestant || 0); });
    return map;
  }, [invoices]);

  const unpaidInvoices = useMemo(() => invoices.filter((item) => Number(item.soldeRestant) > 0), [invoices]);
  const unpaidForSelected = useMemo(() => unpaidInvoices.filter((item) => Number(item.clientId) === Number(selectedThirdParty) || Number(item.client?.id) === Number(selectedThirdParty)), [unpaidInvoices, selectedThirdParty]);
  const unpaidForPayClient = useMemo(() => (payInvoice ? unpaidInvoices.filter((item) => Number(item.clientId) === Number(payInvoice.clientId) || Number(item.client?.id) === Number(payInvoice.clientId)) : []), [unpaidInvoices, payInvoice]);
  const firstUnpaidFor = (clientId) => unpaidInvoices.find((item) => Number(item.clientId) === Number(clientId) || Number(item.client?.id) === Number(clientId)) || null;

  // Relance WhatsApp (ex-onglet « Comptes à recevoir ») : message sur la
  // facture impayée, avec le solde restant.
  const remind = (invoice) => {
    const matched = clients.find((c) => Number(c.id) === Number(invoice.clientId));
    const phone = (invoice.client?.telephone || matched?.telephone || '').replace(/\D/g, '');
    if (!phone) { window.alert(t('Ce client n’a pas de numéro WhatsApp enregistré.', 'This customer has no WhatsApp number saved.')); return; }
    const text = encodeURIComponent(t(`Bonjour ${invoice.client?.nom || matched?.nom || ''}, il reste ${money(invoice.soldeRestant, currency)} à régler pour la facture ${invoice.numeroFacture || ''}. Merci.`, `Hello ${invoice.client?.nom || matched?.nom || ''}, ${money(invoice.soldeRestant, currency)} remains due for invoice ${invoice.numeroFacture || ''}. Thank you.`));
    window.open(`https://wa.me/${phone}?text=${text}`, '_blank');
  };

  const openPay = (invoice) => {
    setPayInvoice(invoice); setPayAmount(''); setPayMode('mobile_money'); setPayDate(today());
    setPayChequeNumber(''); setPayChequeBank(''); setPayMessage('');
  };

  const payClient = payInvoice ? (clients.find((c) => Number(c.id) === Number(payInvoice.clientId)) || payInvoice.client || null) : null;
  const payQuote = payInvoice ? quoteDiscount(payInvoice, payClient, payDate) : null;

  const submitPayment = async (event) => {
    event.preventDefault();
    setPayMessage('');
    if (!payInvoice || Number(payAmount) <= 0) return;
    setBusy(true);
    try {
      const result = await api.post(`/factures/${payInvoice.id}/paiement`, {
        montant: Number(payAmount),
        modePaiement: payMode,
        datePaiement: payDate,
        ...(payMode === 'cheque' ? { numeroCheque: payChequeNumber, banqueCheque: payChequeBank } : {}),
      });
      setPayAmount(''); setPayChequeNumber(''); setPayChequeBank('');
      await loadSupport();
      setLedgerRefresh((value) => value + 1);
      onChanged?.();
      // Bug E : sans compte bancaire désigné, aucun mouvement de
      // trésorerie n'est enregistré — l'avertissement reste affiché
      // dans la modale (montant effacé : pas de double envoi).
      if (result?.tresorerie?.avertissement) { setPayMessage(result.tresorerie.avertissement); return; }
      setPayInvoice(null);
    } catch (error) {
      setPayMessage(error.message || t('Le paiement n’a pas été enregistré.', 'The payment was not recorded.'));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    setAdjustmentAccounts([]);
    if (section === 'checks') return undefined;
    api.get('/comptes-comptables-ajustement?type=client').then((result) => {
      if (!active) return;
      const accounts = result.data || [];
      setAdjustmentAccounts(accounts);
      setAdjustmentAccountId(String(accounts.find((account) => account.numero === '708')?.id || accounts[0]?.id || ''));
    }).catch((error) => {
      if (active) setAdjustmentMessage(error.message || 'Comptes d’ajustement indisponibles.');
    });
    return () => { active = false; };
  }, [section]);

  useEffect(() => {
    setDiscountRate(String(selectedThirdPartyRecord?.escomptePourcentage || 0));
    setDiscountDays(String(selectedThirdPartyRecord?.escompteDelaiJours || 0));
    setNetDays(String(selectedThirdPartyRecord?.delaiPaiement || 30));
    setDiscountTermsMessage('');
  }, [selectedThirdPartyRecord?.id, section]);

  const saveDiscountTerms = async (event) => {
    event.preventDefault();
    if (!selectedThirdPartyRecord) return;
    setDiscountTermsMessage('');
    setBusy(true);
    try {
      await api.put(`/clients/${selectedThirdPartyRecord.id}/conditions-escompte`, {
        escomptePourcentage: Number(discountRate),
        escompteDelaiJours: Number(discountDays),
        delaiPaiement: Number(netDays),
      });
      setDiscountTermsMessage(t('Conditions de paiement enregistrées.', 'Payment terms saved.'));
      await loadSupport();
      setLedgerRefresh((value) => value + 1);
      onChanged?.();
    } catch (error) {
      setDiscountTermsMessage(error.message || t('Les conditions n’ont pas été enregistrées.', 'Payment terms were not saved.'));
    } finally {
      setBusy(false);
    }
  };

  const createAdjustment = async (event) => {
    event.preventDefault();
    if (!selectedAdjustmentInvoice || !selectedThirdPartyRecord) return;
    setAdjustmentMessage('');
    setBusy(true);
    try {
      const result = await api.post(`/factures/${adjustmentInvoice}/notes-debit`, {
        dateNote: adjustmentDate,
        totalHT: Number(adjustmentHT),
        totalTVA: Number(adjustmentVAT || 0),
        compteAjustementId: Number(adjustmentAccountId),
        motif: adjustmentReason,
      });
      setAdjustmentMessage(`${result.data?.note?.numero || ''} · ${t('Note créée, sans mouvement de stock.', 'Note created, no stock movement.')}`);
      setAdjustmentHT('');
      setAdjustmentVAT('0');
      setAdjustmentReason('');
      setAdjustmentInvoice('');
      await loadSupport();
      setLedgerRefresh((value) => value + 1);
      onChanged?.();
    } catch (error) {
      setAdjustmentMessage(error.message || t('La note d’ajustement n’a pas été créée.', 'The adjustment note was not created.'));
    } finally {
      setBusy(false);
    }
  };

  const depositCheck = async (paymentId) => {
    const compteBancaireId = Number(depositBank[paymentId]);
    if (!compteBancaireId) {
      setReturnMessage(t('Choisissez le compte bancaire de dépôt.', 'Choose the bank account for the deposit.'));
      return;
    }
    setBusy(true);
    try {
      await api.post(`/cheques-clients/${paymentId}/depot`, { compteBancaireId, dateDepot: depositDates[paymentId] || today() });
      setReturnMessage(t('Dépôt enregistré en banque; le compte client n’a pas été modifié une seconde fois.', 'Deposit posted to the bank; the customer account was not credited twice.'));
      await loadSupport();
    } catch (error) {
      setReturnMessage(error.message || t('Le dépôt n’a pas été enregistré.', 'The deposit was not recorded.'));
    } finally {
      setBusy(false);
    }
  };

  const movementRows = useMemo(() => ledger?.mouvements || [], [ledger]);
  const listedClients = clients.filter((c) => !q || (c.nom || '').toLowerCase().includes(q.toLowerCase()));

  return <div className="lite-page">
    <div className="lite-page-head">
      <div><span className="eyebrow">{t('Clients', 'Customers')}</span><h1>{t('Compte client', 'Customer account')}</h1>
        <p className="muted">{t('Liste des clients, relevé, paiements, escomptes et chèques reçus.', 'Customer list, statement, payments, discounts and received checks.')}</p>
      </div>
    </div>
    <div className="purchase-tabs" role="tablist">
      {['clients', 'checks'].map((key) => <button key={key} role="tab" aria-selected={section === key} className={section === key ? 'selected' : ''} onClick={() => { setSection(key); setSelectedThirdParty(''); }}>
        {key === 'clients' ? t('Clients', 'Customers') : t('Chèques à déposer', 'Checks to deposit')}
      </button>)}
    </div>

    {section !== 'checks' ? <>
      <section className="list-card" style={{ marginTop: 16 }}>
        <div className="section-title"><h2>{t('Clients et soldes dus', 'Customers and balances due')}</h2><span>{clients.length} {t('clients', 'customers')}</span></div>
        <div className="search-row"><input value={q} onChange={(event) => setQ(event.target.value)} placeholder={t('Rechercher un client', 'Search a customer')} /></div>
        {listedClients.map((c) => {
          const solde = soldeParClient[c.id] || 0;
          const firstUnpaid = firstUnpaidFor(c.id);
          const selected = String(selectedThirdParty) === String(c.id);
          return <div className="debt-row" key={c.id}>
            <div className="avatar small">{(c.nom || '?').slice(0, 1)}</div>
            <div className="grow"><strong>{c.nom}</strong><small>{[c.telephone, c.email, c.ville].filter(Boolean).join(' · ')}</small></div>
            <div className="align-right"><b>{money(solde, currency)}</b><small>{t('à recevoir', 'receivable')}</small></div>
            <button className={selected ? 'primary' : 'outline'} onClick={() => setSelectedThirdParty(String(c.id))}>{selected ? t('Ouvert', 'Open') : t('Ouvrir', 'Open')}</button>
            {firstUnpaid && <button className="outline" onClick={() => openPay(firstUnpaid)}>{t('Encaisser', 'Collect')}</button>}
            {firstUnpaid && <button className="text-button" onClick={() => remind(firstUnpaid)}>{t('WhatsApp', 'WhatsApp')}</button>}
            <button className="text-button" onClick={() => setAnalysis({ id: c.id, nom: c.nom })}>{t('Analyser', 'Analyze')}</button>
          </div>;
        })}
        {!listedClients.length && <p className="muted">{clients.length ? t('Aucun client trouvé.', 'No customer found.') : t('Aucun client.', 'No customers.')}</p>}
      </section>

      {selectedThirdPartyRecord ? <>
        <section className="list-card" style={{ marginTop: 16 }}>
          <div className="section-title"><h2>{t('Relevé —', 'Statement —')} {selectedThirdPartyRecord.nom}</h2></div>
          <form className="lite-form" onSubmit={saveDiscountTerms} style={{ marginTop: 8 }}>
            <div className="section-title"><h2>{t('Conditions de paiement et escompte', 'Payment terms and cash discount')}</h2></div>
            <p className="muted">{t('L’escompte est accordé uniquement si le solde entier est réglé dans le délai indiqué.', 'The discount applies only when the full remaining balance is paid within the stated period.')}</p>
            <div className="form-grid">
              <label>{t('Escompte (%)', 'Discount (%)')}<input type="number" min="0" max="100" step="0.01" value={discountRate} onChange={(event) => setDiscountRate(event.target.value)} required /></label>
              <label>{t('Délai escompte (jours)', 'Discount period (days)')}<input type="number" min="0" max="366" step="1" value={discountDays} onChange={(event) => setDiscountDays(event.target.value)} required /></label>
              <label>{t('Délai net (jours)', 'Net due period (days)')}<input type="number" min="0" max="3660" step="1" value={netDays} onChange={(event) => setNetDays(event.target.value)} required /></label>
            </div>
            {discountTermsMessage && <p role="status" className="muted">{discountTermsMessage}</p>}
            <button className="outline" type="submit" disabled={busy}>{t('Enregistrer les conditions', 'Save terms')}</button>
          </form>
          {ledger && <><div className="metric-grid" style={{ marginTop: 16 }}>
            <div className="metric-card ink"><span>{t('Factures', 'Invoices')}</span><strong>{money(ledger.totaux.factures, currency)}</strong></div>
            <div className="metric-card mint"><span>{t('Paiements reçus', 'Payments received')}</span><strong>{money(ledger.totaux.paiements, currency)}</strong></div>
            <div className="metric-card sand"><span>{t('Avoirs (historique)', 'Credits (history)')}</span><strong>{money(ledger.totaux.retours, currency)}</strong></div>
            <div className="metric-card sand"><span>{t('Notes de débit', 'Debit notes')}</span><strong>{money(ledger.totaux.notesDebit, currency)}</strong></div>
            <div className="metric-card mint"><span>{t('Escomptes', 'Discounts')}</span><strong>{money(ledger.totaux.escomptes, currency)}</strong></div>
            <div className="metric-card ink"><span>{t('Solde à recevoir', 'Balance to collect')}</span><strong>{money(Math.abs(ledger.totaux.solde), currency)}{ledger.totaux.solde < 0 ? ` · ${t('solde créditeur', 'credit balance')}` : ''}</strong></div>
          </div><p className="muted" style={{ marginTop: 12 }}>{t('Le paiement est distinct d’un avoir. Un avoir sur prestation se fait par note de débit ; l’escompte apparaît séparément.', 'A payment is distinct from a credit note. A credit on a service is made with a debit note; discounts are shown separately.')}</p><div className="activity" style={{ marginTop: 16 }}>
            <div className="section-title"><h2>{t('Mouvements du compte', 'Account movements')}</h2></div>
            {movementRows.length ? movementRows.map((row, index) => <div className="activity-row" key={`${row.reference}-${index}`}>
              <span>{String(row.date || '').slice(0, 10)}</span><div><strong>{row.libelle}</strong><small>{row.reference}</small></div>
              <span className={`status ${row.type}`}>{row.type === 'paiement' ? t('Paiement', 'Payment')
                : row.type === 'retour' ? t('Avoir (historique)', 'Credit (history)')
                  : row.type === 'note_debit' ? t('Note de débit', 'Debit note')
                    : row.type === 'note_credit' ? t('Note de crédit', 'Credit note')
                      : row.type === 'escompte' ? t('Escompte', 'Discount')
                        : t('Facture', 'Invoice')}</span>
              <b>{money(row.montant, currency)}</b>
            </div>) : <p className="muted">{t('Aucun mouvement enregistré.', 'No account movements recorded.')}</p>}
          </div></>}
          <div className="section-title" style={{ marginTop: 16 }}><h2>{t('Factures impayées', 'Unpaid invoices')}</h2></div>
          {unpaidForSelected.length ? unpaidForSelected.map((item) => <div className="debt-row" key={item.id}>
            <div className="avatar small">{(item.client?.nom || selectedThirdPartyRecord.nom || '?').slice(0, 1)}</div>
            <div className="grow"><strong>{item.numeroFacture || `#${item.id}`}</strong><small>{String(item.dateFacture || '').slice(0, 10)} · {t('Reste à payer', 'Remaining')}</small></div>
            <b className="debt-amount">{money(item.soldeRestant, currency)}</b>
            <button className="text-button" onClick={() => remind(item)}>{t('WhatsApp', 'WhatsApp')}</button>
            <button className="text-button" onClick={() => setAnalysis({ id: item.clientId || item.client?.id || selectedThirdPartyRecord.id, nom: item.client?.nom || selectedThirdPartyRecord.nom })}>{t('Analyser', 'Analyze')}</button>
            <button className="outline" onClick={() => openPay(item)}>{t('Encaisser', 'Collect')}</button>
          </div>) : <p className="muted">{t('Aucune facture impayée pour ce client.', 'No unpaid invoices for this customer.')}</p>}
        </section>

        <section className="list-card" style={{ marginTop: 16 }}>
          <h2>{t('Note de débit client — ajustement sans retour', 'Customer debit note — adjustment without return')}</h2>
          <p className="muted">{t('Cette note augmente le montant dû par le client. Elle ne modifie pas le stock.', 'This note increases the customer balance and does not change stock.')}</p>
          <form className="lite-form" onSubmit={createAdjustment}>
            <label>{t('Facture d’origine', 'Source invoice')}
              <select value={adjustmentInvoice} onChange={(event) => setAdjustmentInvoice(event.target.value)} required>
                <option value="">{t('Choisir une facture', 'Choose an invoice')}</option>
                {adjustmentInvoices.filter((item) => Number(item.clientId) === Number(selectedThirdParty))
                  .map((item) => <option key={item.id} value={item.id}>{invoiceLabel(item)}</option>)}
              </select>
            </label>
            <label>{t('Date de la note', 'Note date')}<input type="date" value={adjustmentDate} onChange={(event) => setAdjustmentDate(event.target.value)} required /></label>
            <label>{t('Montant hors taxes', 'Amount before tax')}<input type="number" min="0.01" step="0.01" value={adjustmentHT} onChange={(event) => setAdjustmentHT(event.target.value)} required /></label>
            <label>{t('TVA', 'VAT')}<input type="number" min="0" step="0.01" value={adjustmentVAT} onChange={(event) => setAdjustmentVAT(event.target.value)} required /></label>
            <label>{t('Compte d’ajustement', 'Adjustment account')}
              <select value={adjustmentAccountId} onChange={(event) => setAdjustmentAccountId(event.target.value)} required>
                <option value="">{t('Choisir un compte', 'Choose an account')}</option>
                {adjustmentAccounts.map((account) => <option key={account.id} value={account.id}>{account.numero} · {account.nom}</option>)}
              </select>
            </label>
            <label>{t('Motif', 'Reason')}<input maxLength="500" value={adjustmentReason} onChange={(event) => setAdjustmentReason(event.target.value)} required /></label>
            {(Number(adjustmentHT) > 0) && <p className="muted">{t('Total TTC', 'Total including tax')}: {money(Number(adjustmentHT) + Number(adjustmentVAT || 0), currency)}</p>}
            {adjustmentMessage && <p role="status" className="muted">{adjustmentMessage}</p>}
            <button className="primary" type="submit" disabled={busy || !adjustmentInvoice || !adjustmentAccountId}>{t('Créer la note et l’écriture', 'Create note and journal entry')}</button>
          </form>
        </section>
      </> : <p className="muted" style={{ marginTop: 16 }}>{t('Choisissez un client dans la liste pour voir son relevé.', 'Choose a customer from the list to see their statement.')}</p>}
    </> : <section className="list-card" style={{ marginTop: 16 }}>
      <h2>{t('Chèques reçus', 'Received checks')}</h2>
      {checks.length ? checks.map(({ paiement, client, facture }) => <div className="activity-row" key={paiement.id}>
        <div><strong>{client?.nom || t('Client', 'Customer')} · {money(paiement.montant, currency)}</strong><small>{paiement.numeroCheque} · {facture?.numeroFacture || ''} · {paiement.datePaiement}</small></div>
        <select aria-label={t('Compte bancaire de dépôt', 'Deposit bank account')} value={depositBank[paiement.id] || ''} onChange={(event) => setDepositBank((current) => ({ ...current, [paiement.id]: event.target.value }))}>
          <option value="">{t('Choisir la banque', 'Choose bank')}</option>
          {banks.map((bank) => <option key={bank.id} value={bank.id}>{bank.nomCompte}{bank.banque ? ` · ${bank.banque}` : ''}</option>)}
        </select>
        <input type="date" aria-label={t('Date du dépôt', 'Deposit date')} value={depositDates[paiement.id] || today()} onChange={(event) => setDepositDates((current) => ({ ...current, [paiement.id]: event.target.value }))} data-testid={`input-deposit-date-${paiement.id}`} />
        <button className="outline" disabled={busy} onClick={() => depositCheck(paiement.id)}>{t('Enregistrer le dépôt', 'Record deposit')}</button>
      </div>) : <p className="muted">{t('Aucun chèque reçu en attente de dépôt.', 'No received checks awaiting deposit.')}</p>}
    </section>}

    {payInvoice && <div className="lite-modal-backdrop" role="presentation"><section className="lite-modal" role="dialog" aria-modal="true">
      <header><h2>{t('Enregistrer un paiement', 'Record payment')}</h2><button className="icon-button" onClick={() => setPayInvoice(null)} aria-label={t('Fermer', 'Close')}>×</button></header>
      <form className="lite-form" onSubmit={submitPayment}>
        <p>{payInvoice.client?.nom || payClient?.nom || ''} · {payInvoice.numeroFacture || ''} · {t('Reste à payer', 'Remaining')} {money(payInvoice.soldeRestant, currency)}</p>
        <label>{t('Facture à régler', 'Invoice to pay')}<select value={payInvoice.id} onChange={(event) => { const next = invoices.find((item) => String(item.id) === event.target.value); if (next) { setPayInvoice(next); setPayAmount(''); } }}>
          {unpaidForPayClient.map((item) => <option key={item.id} value={item.id}>{item.numeroFacture || `#${item.id}`} · {money(item.soldeRestant, currency)}</option>)}
        </select></label>
        <label>{t('Montant reçu', 'Amount received')}<input autoFocus type="number" min="1" max={payInvoice.soldeRestant} step="0.01" value={payAmount} onChange={(event) => setPayAmount(event.target.value)} required /></label>
        {payQuote && <p className="muted">
          {t(`Escompte ${payQuote.rate}% si le solde entier est payé avant le ${payQuote.cutoff} :`, `Discount ${payQuote.rate}% if the full balance is paid by ${payQuote.cutoff}:`)} {money(payQuote.discount, currency)} · {t('paiement net', 'net payment')} {money(payQuote.net, currency)}.
          <button type="button" className="outline" style={{ marginLeft: 8 }} onClick={() => setPayAmount(payQuote.net.toFixed(2))}>{t('Utiliser ce montant', 'Use this amount')}</button>
        </p>}
        <label>{t('Date du paiement', 'Payment date')}<input type="date" required value={payDate} onChange={(event) => setPayDate(event.target.value)} data-testid="input-payment-date" /></label>
        <label>{t('Mode de paiement', 'Payment method')}<select value={payMode} onChange={(event) => setPayMode(event.target.value)}>
          <option value="especes">{t('Espèces', 'Cash')}</option>
          <option value="virement">{t('Virement', 'Bank transfer')}</option>
          <option value="mobile_money">{t('Mobile money (TMoney / Flooz)', 'Mobile money')}</option>
          <option value="carte_bancaire">{t('Carte bancaire', 'Bank card')}</option>
          <option value="cheque">{t('Chèque', 'Cheque')}</option>
        </select></label>
        {payMode === 'cheque' && <><label>{t('Numéro du chèque', 'Cheque number')}<input required value={payChequeNumber} onChange={(event) => setPayChequeNumber(event.target.value)} /></label><label>{t('Banque du chèque', 'Cheque bank')}<input value={payChequeBank} onChange={(event) => setPayChequeBank(event.target.value)} /></label></>}
        {payMessage && <p role="status" className="muted">{payMessage}</p>}
        <button className="primary wide" disabled={busy}>{t('Confirmer', 'Confirm')}</button>
      </form>
    </section></div>}
    {analysis && <PaymentAnalysis client={analysis} t={t} settings={settings} onClose={() => setAnalysis(null)} />}
  </div>;
}
