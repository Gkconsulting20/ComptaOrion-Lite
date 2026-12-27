import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import api from './api.js';
import { Login } from './pages/Login';
import { cacheRead, cacheWrite, listQueue, queueWrite, removeQueue } from './liteDb.js';
import AiAssistant from './AiAssistant.jsx';
import PaymentAnalysis from './PaymentAnalysis.jsx';
import FinancialStatements from './FinancialStatements.jsx';
import CommercialSpace from './CommercialSpace.jsx';
import AccountingAccountsPage from './AccountingAccountsPage.jsx';
import BankReconciliationPage from './bank-reconciliation/BankReconciliationPage.jsx';
import { setAuthTokenGetter } from '@workspace/api-client-react';
import './lite.css';

setAuthTokenGetter(() => (typeof localStorage === 'undefined' ? null : localStorage.getItem('token')));

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// Lite est en XOF partout (Cap) : toute ancienne étiquette EUR/USD/FCFA
// encore en préférence locale est affichée XOF, sans conversion de montant.
const normalizeCurrency = () => 'XOF';
const money = (v, currency = 'XOF') => `${Math.round(Number(v) || 0).toLocaleString('fr-FR')} ${normalizeCurrency(currency)}`;
const unwrap = (r) => r?.data?.data || r?.data || r || [];
const dateOf = (x) => String(x || '').slice(0, 10);
// Factures fournisseurs : l'API GET /achats/factures renvoie des lignes
// PLATES ({ ...facture, fournisseur }), jamais d'objet `facture` imbriqué
// (backend achats.js : `...r.facture, fournisseur: r.fournisseur`). Le
// module Fournisseur supposait la forme imbriquée et plantait sur
// `f.id` / `f.statut` dès qu'on l'ouvrait (5 déc. 2026). Cette fonction
// accepte les deux formes : la liste est normalisée une fois, au
// chargement, et les composants n'utilisent plus que la forme plate.
const normalizeAchat = (row) => {
  if (!row || typeof row !== 'object') return null;
  const f = row.facture || row;
  if (!f || typeof f !== 'object') return null;
  return { ...f, fournisseur: row.fournisseur || f.fournisseur || null };
};
const operationId = () => `lite-${Date.now().toString(36)}-${crypto.randomUUID?.() || Math.random().toString(36).slice(2)}`;
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

// Démo figée en lecture seule (Cap, 11 déc. 2026) : pas de bouton de
// réinitialisation visiteur, les données ne se modifient pas.
function DemoBanner({ t, onCreateAccount, onQuit }) {
  return <div className="demo-banner" data-testid="banner-demo" role="status">
    <span><strong>{t('Démonstration', 'Demonstration')}</strong> — {t('Données fictives figées, en lecture seule. Pour tester avec vos propres données, démarrez l’essai gratuit de 30 jours.', 'Frozen fictitious data, read-only. To test with your own data, start the free 30-day trial.')}</span>
    <span className="demo-banner-actions">
      <button type="button" onClick={onCreateAccount}>{t('Essai gratuit 30 jours', 'Free 30-day trial')}</button>
      <button type="button" onClick={onQuit}>{t('Quitter la démo', 'Leave the demo')}</button>
    </span>
  </div>;
}

function Modal({ title, children, onClose }) {
  return <div className="lite-modal-backdrop" role="presentation"><section className="lite-modal" role="dialog" aria-modal="true">
    <header><h2>{title}</h2><button className="icon-button" onClick={onClose} aria-label="Fermer">×</button></header>{children}
  </section></div>;
}

// Garde-fou (refonte 5 déc. 2026) : un plantage dans un module ne doit
// JAMAIS démonter toute l'application ni faire perdre les données
// chargées. La limite est posée par module : en cas d'erreur, seul le
// module affiche un message, le reste (barre latérale, données) survit,
// et « Retour à Aujourd'hui » rouvre le module à neuf (la clé change).
class ModuleErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error(error, info?.componentStack); }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="lite-error-card" role="alert">
      <strong>Un problème est survenu dans ce module.</strong>
      <span>Vos données ne sont pas touchées. Revenez à Aujourd'hui, puis rouvrez le module.</span>
      <button className="primary" type="button" onClick={this.props.onBack}>Retour à Aujourd'hui</button>
    </div>;
  }
}

export default function LiteApp({ onLogout }) {
  const [user, setUser] = useState(() => JSON.parse(localStorage.getItem('user') || 'null'));
  const [accessMessage, setAccessMessage] = useState('');
  const locallyExpired = Number.isFinite(Date.parse(user?.trialEndsAt || ''))
    && Date.now() >= Date.parse(user.trialEndsAt);
  useEffect(() => {
    const onTrialExpired = (event) => {
      localStorage.removeItem('token');
      localStorage.removeItem('refreshToken');
      localStorage.removeItem('sessionId');
      localStorage.removeItem('user');
      localStorage.removeItem('demo');
      setAccessMessage(event.detail?.error || 'La période d’essai est terminée. Contactez ComptaOrion pour réactiver votre accès.');
      setUser(null);
    };
    window.addEventListener('lite-trial-expired', onTrialExpired);
    return () => window.removeEventListener('lite-trial-expired', onTrialExpired);
  }, []);
  useEffect(() => {
    if (!locallyExpired) return;
    localStorage.removeItem('token');
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('sessionId');
    localStorage.removeItem('user');
    localStorage.removeItem('demo');
    setAccessMessage('La période d’essai est terminée. Contactez ComptaOrion pour réactiver votre accès.');
    setUser(null);
  }, [locallyExpired]);
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== null && event.key !== 'token' && event.key !== 'user') return;
      const token = localStorage.getItem('token');
      let nextUser = null;
      try {
        nextUser = JSON.parse(localStorage.getItem('user') || 'null');
      } catch {
        nextUser = null;
      }
      if (!token || !nextUser) {
        setUser(null);
        setAccessMessage('La session a été fermée dans un autre onglet.');
        return;
      }
      setUser(nextUser);
      setAccessMessage('');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  if (!localStorage.getItem('token') || !user || locallyExpired) {
    const initialMode = localStorage.getItem('lite-initial-mode') || 'login';
    if (initialMode !== 'login') localStorage.removeItem('lite-initial-mode');
    return <Login initialMessage={accessMessage} initialMode={initialMode} onLoginSuccess={(nextUser) => { setAccessMessage(''); setUser(nextUser); }} />;
  }
  return <LiteShell user={user} onLogout={() => { setUser(null); onLogout?.(); }} />;
}

function LiteShell({ user, onLogout }) {
  const [page, setPage] = useState('today');
  const [pageTab, setPageTab] = useState(null);
  // Restructuration Lite (3 déc. 2026, Cap) : aller à un module,
  // éventuellement sur un onglet précis (ex. depuis les actions rapides
  // d'Aujourd'hui). Le module est remonté (key) quand l'onglet demandé
  // change, pour ouvrir le bon onglet.
  const goTo = useCallback((nextPage, nextTab) => { setPage(nextPage); setPageTab(nextTab || null); }, []);
  const isDemo = user.isDemo === true || localStorage.getItem('demo') === '1';
  const isPlatformOwner = user.role === 'admin' && String(user.email || '').trim().toLowerCase() === 'admin@orionexa.net';
  const [online, setOnline] = useState(navigator.onLine);
  const [pending, setPending] = useState(0);
  const [pendingItems, setPendingItems] = useState([]);
  const [settings, setSettings] = useState(() => { const saved = JSON.parse(localStorage.getItem(`lite-settings-${user.id || user.entrepriseId}`) || '{"language":"fr","currency":"XOF"}'); return { ...saved, currency: normalizeCurrency(saved.currency) }; });
  const [installPrompt, setInstallPrompt] = useState(null);
  const [toast, setToast] = useState('');
  const scope = `${user.entrepriseId || 'company-none'}:${user.id || 'user-none'}`;
  const [data, setData] = useState({ clients: [], invoices: [], products: [], expenses: [], daySummary: null });
  const [loadError, setLoadError] = useState('');
  const t = useCallback((fr, en) => settings.language === 'fr' ? fr : en, [settings.language]);
  const refreshQueue = useCallback(async () => {
    const items = await listQueue(scope);
    setPendingItems(items);
    setPending(items.length);
    return items;
  }, [scope]);
  const syncQueue = useCallback(async () => {
    if (!navigator.onLine) return;
    const items = await listQueue(scope);
    for (const item of items) {
      if (!['/factures/lite-sale', '/depenses/lite-create', '/depenses/create'].includes(item.endpoint)) continue;
      try { await api.post(item.endpoint, item.payload, { headers: { 'X-Idempotency-Key': item.opId } }); await removeQueue(scope, item.opId); }
      catch (error) { if (error?.status === 409) setToast(t('Synchronisation en cours côté serveur, nouvelle tentative plus tard.', 'Server is still processing this operation; it will be retried later.')); break; }
    }
    await refreshQueue();
  }, [refreshQueue, scope, settings.language]);
  const write = useCallback(async (endpoint, payload, optimistic, existingOperationId) => {
    const opId = existingOperationId || operationId();
    const queueable = endpoint === '/factures/lite-sale' || endpoint === '/depenses/lite-create';
    if (!navigator.onLine) {
      if (!queueable) { setToast(t('Cette opération nécessite une connexion.', 'This operation requires a connection.')); return { failed: true, offline: true }; }
      await queueWrite(scope, opId, endpoint, payload); await refreshQueue(); setToast(t('Enregistré sur cet appareil — en attente de synchronisation', 'Saved on this device — waiting to sync')); return { queued: true, opId };
    }
    try { const result = await api.post(endpoint, payload, { headers: { 'X-Idempotency-Key': opId } }); setToast(t('Enregistré', 'Saved')); return result; }
    catch (e) {
      if (e instanceof TypeError || /failed to fetch|network|offline/i.test(e?.message || '')) {
        if (!queueable) { setToast(t('Connexion instable : cette opération n’a pas été enregistrée. Réessayez.', 'Connection failed: this operation was not saved. Please retry.')); return { failed: true, offline: true }; }
        await queueWrite(scope, opId, endpoint, payload); await refreshQueue(); setToast(t('Réseau indisponible — mis en attente, rien n’est perdu', 'Network unavailable — queued safely')); return { queued: true, opId };
      }
      setToast(e?.message || t('Impossible d’enregistrer', 'Could not save'));
      return { failed: true, error: e };
    }
  }, [refreshQueue, scope, settings.language]);
  const load = useCallback(async () => {
    const key = `lite-data-${user.entrepriseId || user.id}`;
    try {
      // Chargement regroupé (28 nov. 2026, perf) : 1 requête au lieu de 5.
      // Repli sur les 5 appels historiques si l'endpoint regroupé échoue.
      let next;
      try {
        const tb = await api.get('/tableau-bord', { limit: 100, date: today() });
        next = { clients: unwrap(tb?.clients), invoices: unwrap(tb?.factures).map(x => ({ ...(x.facture || x), client: x.client })), products: unwrap(tb?.produits), expenses: unwrap(tb?.depenses), daySummary: tb?.jour || null };
      } catch {
        const [c, f, p, e, d] = await Promise.all([api.get('/clients', { limit: 100 }), api.get('/factures', { limit: 100 }), api.get('/produits', { limit: 100 }), api.get('/depenses/list'), api.get('/factures/lite-day', { date: today() })]);
        next = { clients: unwrap(c), invoices: unwrap(f).map(x => ({ ...(x.facture || x), client: x.client })), products: unwrap(p), expenses: unwrap(e), daySummary: d?.data || null };
      }
      setData(next); setLoadError(''); await cacheWrite(key, next);
    } catch { const cached = await cacheRead(key); if (cached) { setData(cached); setLoadError(''); } else setLoadError('Impossible de charger vos données. Vérifiez votre connexion puis réessayez.'); }
  }, [user.entrepriseId, user.id]);
  const visibleData = useMemo(() => {
    const invoices = [...data.invoices];
    const expenses = [...data.expenses];
    let pendingSales = 0;
    let pendingPayments = 0;
    pendingItems.forEach((item) => {
      if (item.endpoint === '/factures/lite-sale') {
        const payload = item.payload || {};
        const client = payload.clientId
          ? data.clients.find(c => Number(c.id) === Number(payload.clientId))
          : payload.newClient;
        const subtotal = (payload.items || []).reduce(
          (sum, line) => sum + Number(line.quantite || 0) * Number(line.prixUnitaire || 0),
          0
        );
        const vatRate = Number(data.daySummary?.tauxTva ?? 18);
        const total = subtotal * (1 + vatRate / 100);
        const paid = Number(payload.paiement?.montant || 0);
        invoices.unshift({
          id: `pending-${item.opId}`,
          clientId: payload.clientId,
          client: client ? { id: client.id, nom: client.nom, telephone: client.telephone } : null,
          dateFacture: payload.dateFacture || today(),
          totalHT: subtotal,
          totalTTC: total,
          montantPaye: paid,
          soldeRestant: Math.max(0, total - paid),
          statut: 'en_attente_sync',
          numeroFacture: t('En attente de synchronisation', 'Pending sync'),
          pendingSync: true,
          items: payload.items || [],
        });
        if ((payload.dateFacture || today()) === today()) pendingSales += total;
        if (paid > 0 && (payload.paiement?.datePaiement || payload.dateFacture || today()) === today()) {
          pendingPayments += paid;
        }
      } else if (item.endpoint === '/depenses/lite-create' || item.endpoint === '/depenses/create') {
        const payload = item.payload || {};
        expenses.unshift({
          id: `pending-${item.opId}`,
          description: payload.description,
          montant: Number(payload.montant || 0),
          dateDepense: payload.dateDepense || today(),
          statut: 'en_attente_sync',
          pendingSync: true,
        });
      }
    });
    const daySummary = {
      ...(data.daySummary || { date: today(), ventes: 0, encaissements: 0, nombreVentes: 0, nombrePaiements: 0 }),
      ventes: Number(data.daySummary?.ventes || 0) + pendingSales,
      encaissements: Number(data.daySummary?.encaissements || 0) + pendingPayments,
    };
    return { ...data, invoices, expenses, daySummary };
  }, [data, pendingItems, t]);
  useEffect(() => { load(); refreshQueue(); const on = async () => { setOnline(true); await syncQueue(); await load(); }; const off = () => setOnline(false); const install = (e) => { e.preventDefault(); setInstallPrompt(e); }; window.addEventListener('online', on); window.addEventListener('offline', off); window.addEventListener('beforeinstallprompt', install); return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); window.removeEventListener('beforeinstallprompt', install); }; }, [load, refreshQueue, syncQueue]);
  useEffect(() => { if (toast) { const id = setTimeout(() => setToast(''), 3200); return () => clearTimeout(id); } }, [toast]);
  const logout = () => {
    const token = localStorage.getItem('token');
    const sessionId = Number(localStorage.getItem('sessionId'));
    if (token && Number.isInteger(sessionId) && sessionId > 0) {
      void fetch(`${api.baseURL}/auth-security/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId }),
        keepalive: true,
      }).catch(() => {});
    }
    ['token', 'refreshToken', 'sessionId', 'user', 'entrepriseId', 'entreprise', 'demo'].forEach((key) => localStorage.removeItem(key));
    onLogout?.();
  };
  // Démo figée (Cap, 11 déc. 2026) : aucune réinitialisation visiteur,
  // la conversion crée un vrai compte.
  const createAccountFromDemo = () => {
    localStorage.setItem('lite-initial-mode', 'register');
    logout();
  };
  const saveSettings = (next) => { setSettings(next); localStorage.setItem(`lite-settings-${user.id || user.entrepriseId}`, JSON.stringify(next)); setToast(t('Préférences enregistrées', 'Preferences saved')); };
  // Restructuration Lite (3 déc. 2026, Cap) : 6 modules — Aujourd'hui,
  // Client, Fournisseur, Trésorerie, Dépenses, Réglages. Les anciennes
  // entrées (Ventes, Clients & dettes, Reçus & rapports, Comptes, Banque,
  // Saisie par photo, Tests) deviennent des onglets ou des fonctionnalités
  // à l'intérieur des modules.
  const nav = [
    ['today', t('Aujourd’hui', 'Today'), '⌂'],
    ['client', t('Client', 'Customer'), '◎'],
    ['fournisseur', t('Fournisseur', 'Supplier'), '▣'],
    ['tresorerie', t('Trésorerie', 'Treasury'), '¤'],
    ['expenses', t('Dépenses', 'Expenses'), '−'],
    ['settings', t('Réglages', 'Settings'), 'S'],
    ...(isPlatformOwner ? [['commercial', t('Espace commercial', 'Commercial space'), 'C']] : [])
  ];
  // Refonte desktop (3 déc. 2026) : barre latérale structurée par groupes
  // (Général / Gestion / Application) avec libellés de section.
  const navGroups = [
    { label: t('Général', 'General'), ids: ['today'] },
    { label: t('Gestion', 'Management'), ids: ['client', 'fournisseur', 'tresorerie', 'expenses'] },
    { label: t('Application', 'App'), ids: ['settings', 'commercial'] },
  ];
  if (page === 'commercial' && isPlatformOwner) return <CommercialSpace onBack={() => setPage('today')} />;
  return <div className="lite-app">
      <aside className="lite-sidebar"><div className="lite-brand"><img src="/logo-comptaorion.png" alt="" /><span>ComptaOrion <b>Lite</b></span></div><nav>{navGroups.map(group => { const items = nav.filter(([id]) => group.ids.includes(id)); if (!items.length) return null; return <div key={group.label} className="lite-side-group"><div className="lite-side-label">{group.label}</div>{items.map(([id, label, mark]) => <button key={id} data-testid={`nav-${id}`} className={page === id ? 'active' : ''} onClick={() => goTo(id)}><i>{mark}</i>{label}</button>)}</div>; })}</nav><div className="lite-side-foot"><div className="lite-side-user"><span className="avatar">{(user.prenom || user.nom || 'O').slice(0, 1).toUpperCase()}</span><span>{user.prenom || user.nom || 'Mon entreprise'}</span></div><button className="lite-logout" data-testid="button-logout" onClick={logout}><span aria-hidden="true">↪</span>{t('Se déconnecter', 'Log out')}</button></div></aside>
       <main className="lite-main">{isDemo && <DemoBanner t={t} onCreateAccount={createAccountFromDemo} onQuit={logout} />}<header className="lite-topbar"><div><span className={`network-dot ${online ? 'is-online' : ''}`}></span>{online ? t('En ligne', 'Online') : t('Hors connexion', 'Offline')}</div><div className="top-actions"><Link className="lite-guide-link" href="/guide">{t('Guide', 'Guide')}</Link>{isPlatformOwner && <button className="owner-portal-link" data-testid="nav-commercial-mobile" onClick={() => setPage('commercial')}>{t('Espace commercial', 'Commercial space')}</button>}{pending > 0 && <button className="sync-pill" onClick={syncQueue}>{pending} {t('à synchroniser', 'pending')}</button>}<button className="mobile-menu" onClick={() => setPage('today')}>ComptaOrion <b>Lite</b></button><button className="mobile-logout" data-testid="button-logout-mobile" onClick={logout}>{t('Déconnexion', 'Log out')}</button></div></header><div className="lite-content"><div className="lite-page">{loadError && <div className="lite-error" role="alert"><span>{loadError}</span> <button className="text-button" type="button" onClick={load}>{t('Réessayer', 'Retry')}</button></div>}{page === 'today' && <ModuleErrorBoundary key="today" onBack={() => goTo('today')}><Today data={visibleData} settings={settings} t={t} setPage={goTo} /></ModuleErrorBoundary>}
        {page === 'client' && <ModuleErrorBoundary key={`client:${pageTab || ''}`} onBack={() => goTo('today')}><ClientModule key={`client:${pageTab || ''}`} initialTab={pageTab} data={visibleData} rawData={data} settings={settings} t={t} write={write} reload={load} notify={setToast} /></ModuleErrorBoundary>}
      {page === 'fournisseur' && <ModuleErrorBoundary key={`fournisseur:${pageTab || ''}`} onBack={() => goTo('today')}><FournisseurModule key={`fournisseur:${pageTab || ''}`} initialTab={pageTab} data={visibleData} settings={settings} t={t} write={write} reload={load} notify={setToast} goTo={goTo} /></ModuleErrorBoundary>}
       {page === 'expenses' && <ModuleErrorBoundary key="expenses" onBack={() => goTo('today')}><Expenses data={visibleData} user={user} settings={settings} t={t} write={write} reload={load} /></ModuleErrorBoundary>}
       {page === 'tresorerie' && <ModuleErrorBoundary key={`tresorerie:${pageTab || ''}`} onBack={() => goTo('today')}><TresorerieModule key={`tresorerie:${pageTab || ''}`} initialTab={pageTab} data={visibleData} settings={settings} t={t} write={write} reload={load} notify={setToast} /></ModuleErrorBoundary>}

      {page === 'settings' && <ModuleErrorBoundary key="settings" onBack={() => goTo('today')}><Settings settings={settings} saveSettings={saveSettings} t={t} logout={logout} installPrompt={installPrompt} user={user} /></ModuleErrorBoundary>}
        </div></div>{toast && <div className="lite-toast">{toast}<span></span></div>}<nav className="lite-bottom-nav">{nav.filter(([id]) => id !== 'commercial').map(([id, label, mark]) => <button key={id} data-testid={`mobile-nav-${id}`} className={page === id ? 'active' : ''} onClick={() => goTo(id)}><i>{mark}</i><small>{label}</small></button>)}</nav></main>
  </div>;
}

function PageHead({ eyebrow, title, action, children }) { return <div className="lite-page-head"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1>{children}</div>{action}</div>; }
function Today({ data, settings, t, setPage }) {
  const day = today(), sales = data.invoices.filter(i => dateOf(i.dateFacture) === day && i.statut !== 'annulee'), expenses = data.expenses.filter(e => dateOf(e.dateDepense) === day);
  const totalSales = Number(data.daySummary?.ventes ?? sales.reduce((s, x) => s + Number(x.totalTTC || 0), 0)), totalReceived = Number(data.daySummary?.encaissements ?? sales.reduce((s, x) => s + Number(x.montantPaye || 0), 0)), totalExpenses = expenses.reduce((s, x) => s + Number(x.montant || 0), 0), debts = data.invoices.reduce((s, x) => s + Number(x.soldeRestant || 0), 0);
  return <>
    <p className="today-date">{new Date().toLocaleDateString(settings.language === 'fr' ? 'fr-FR' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</p>
    <section className="hero-metric"><span>{t('Solde du jour', 'Today’s balance')}</span><strong>{money(totalReceived - totalExpenses, settings.currency)}</strong><small>{t('Encaissements moins dépenses du jour', 'Today’s payments received minus expenses')}</small></section>
    <div className="metric-grid"><Metric label={t('Ventes du jour', 'Today’s sales')} value={money(totalSales, settings.currency)} tone="coral" /><Metric label={t('Dépenses', 'Expenses')} value={money(totalExpenses, settings.currency)} tone="sand" /><Metric label={t('À recevoir', 'Receivable')} value={money(debts, settings.currency)} tone="ink" /><Metric label={t('Prestations', 'Services')} value={data.products.length} tone="mint" /></div>
    <div className="dashboard-lower"><section className="quick-actions">
      <div className="section-title"><h2>{t('Gagner du temps', 'Save time')}</h2><span>{t('Actions rapides', 'Quick actions')}</span></div>
      <div className="action-grid">
        <button className="primary" onClick={() => setPage('client', 'factures')}><b>+</b><span>{t('Nouvelle facture', 'New invoice')}</span></button>
        <button className="outline" onClick={() => setPage('expenses')}><b>−</b><span>{t('Ajouter une dépense', 'Add expense')}</span></button>
        <button className="outline" onClick={() => setPage('client', 'compte-client')}><b>◎</b><span>{t('Relancer un client', 'Remind customer')}</span></button>
        <button className="outline photo-entry-action" onClick={() => setPage('fournisseur', 'saisie-photo')} data-testid="button-photo-entry"><b>▧</b><span>{t('Saisir une facture par photo', 'Enter an invoice from a photo')}</span></button>
      </div>
    </section>
    <section className="activity"><div className="section-title"><h2>{t('Dernière activité', 'Recent activity')}</h2><button onClick={() => setPage('client', 'rapports')}>{t('Voir tout', 'View all')}</button></div>{[...sales, ...expenses].slice(0, 5).map((x, i) => <div className="activity-row" key={x.id || i}><span className={`activity-mark ${x.montant ? 'out' : 'in'}`}>{x.montant ? '−' : '+'}</span><div><strong>{x.montant ? x.description : x.client?.nom || t('Vente comptant', 'Cash sale')}</strong><small>{dateOf(x.dateDepense || x.dateFacture)}</small></div><b>{money(x.montant || x.totalTTC, settings.currency)}</b></div>)}{sales.length + expenses.length === 0 && <Empty text={t('Votre journée commence ici.', 'Your day starts here.')} />}</section></div>
  </>;
}
function Metric({ label, value, tone }) { return <div className={`metric-card ${tone}`}><span>{label}</span><strong>{value}</strong></div>; }
function Empty({ text, secondary }) { return <div className="empty-state"><strong>{text}</strong><span>{secondary || 'Rien à afficher pour l’instant.'}</span></div>; }

function Sales({ data, settings, t, write, reload, notify }) {
  const [open, setOpen] = useState(false), [client, setClient] = useState(''), [search, setSearch] = useState(''), [statut, setStatut] = useState('toutes'), [items, setItems] = useState([{ description: '', quantite: 1, prixUnitaire: 0, produitId: '' }]), [paid, setPaid] = useState(0), [paymentMode, setPaymentMode] = useState('especes'), [numeroCheque, setNumeroCheque] = useState(''), [banqueCheque, setBanqueCheque] = useState(''), [newClient, setNewClient] = useState(false), [newName, setNewName] = useState(''), [newPhone, setNewPhone] = useState(''), [newDelai, setNewDelai] = useState(30);
  // Dates d'opération modifiables (défaut : jour de saisie). Échéance et
  // paiement suivent la date de facture tant qu'ils n'ont pas été
  // modifiés à la main — reprendre une facture 2026 payée le jour même
  // ne demande qu'un seul changement de date.
  const [dateFacture, setDateFacture] = useState(today), [dateEcheance, setDateEcheance] = useState(today), [datePaiement, setDatePaiement] = useState(today);
  const [echeanceTouchee, setEcheanceTouchee] = useState(false), [paiementTouche, setPaiementTouche] = useState(false);
  const changeDateFacture = (value) => { setDateFacture(value); if (!echeanceTouchee) setDateEcheance(value); if (!paiementTouche) setDatePaiement(value); };
  const subtotal = items.reduce((s, i) => s + Number(i.quantite || 0) * Number(i.prixUnitaire || 0), 0);
  const updateItem = (index, changes) => setItems(current => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...changes } : item));
  const updateProduct = (index, value) => {
    const product = data.products.find(p => String(p.id) === value);
    updateItem(index, { produitId: value, description: product?.nom || '', prixUnitaire: product?.prixVente ?? 0 });
  };
  const addItem = () => setItems(current => [...current, { description: '', quantite: 1, prixUnitaire: 0, produitId: '' }]);
  const removeItem = (index) => setItems(current => current.length === 1 ? current : current.filter((_, itemIndex) => itemIndex !== index));
  const submit = async (e) => {
    e.preventDefault();
    if ((!client && !newName) || items.some(item => !item.description.trim() || Number(item.quantite) <= 0 || Number(item.prixUnitaire) < 0)) return;
    const result = await write('/factures/lite-sale', {
      ...(client ? { clientId: Number(client) } : { newClient: { nom: newName, telephone: newPhone, delaiPaiement: Number(newDelai) || 30 } }),
      dateFacture, dateEcheance: dateEcheance || undefined,
      paiement: Number(paid) > 0 ? { montant: Number(paid), modePaiement: paymentMode, datePaiement, ...(paymentMode === 'cheque' ? { numeroCheque, banqueCheque } : {}) } : undefined,
      notes: 'Créée depuis ComptaOrion Lite',
      items: items.map(i => ({ produitId: i.produitId ? Number(i.produitId) : undefined, description: i.description, quantite: Number(i.quantite), prixUnitaire: Number(i.prixUnitaire), remise: 0 }))
    });
    if (result?.failed) return;
    setOpen(false); setPaid(0); setNumeroCheque(''); setBanqueCheque(''); setItems([{ description: '', quantite: 1, prixUnitaire: 0, produitId: '' }]); setDateFacture(today()); setDateEcheance(today()); setDatePaiement(today()); setEcheanceTouchee(false); setPaiementTouche(false); reload();
  };
  const filtered = data.invoices.filter(i => (!search || (i.client?.nom || '').toLowerCase().includes(search.toLowerCase()) || (i.numeroFacture || '').toLowerCase().includes(search.toLowerCase())) && (statut === 'toutes' || (statut === 'a-recevoir' ? Number(i.soldeRestant || 0) > 0 : i.statut === statut)));
  const totalFiltre = filtered.reduce((s, x) => s + Number(x.totalTTC || 0), 0);
  const resteFiltre = filtered.reduce((s, x) => s + Number(x.soldeRestant || 0), 0);
  return <><div className="search-row"><input placeholder={t('Rechercher une facture ou un client', 'Search invoices or customer')} value={search} onChange={e => setSearch(e.target.value)} /><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouvelle facture', 'New invoice')}</button></div><div className="filter-chips" role="group" aria-label={t('Filtrer par statut', 'Filter by status')}>{[['toutes', t('Toutes', 'All')], ['payee', t('Payées', 'Paid')], ['envoyee', t('Envoyées', 'Sent')], ['a-recevoir', t('À recevoir', 'Receivable')]].map(([id, label]) => <button key={id} type="button" className={statut === id ? 'chip active' : 'chip'} onClick={() => setStatut(id)}>{label}</button>)}</div><p className="list-total"><span>{filtered.length} {t('facture(s)', 'invoice(s)')}</span><span>{t('Total', 'Total')} : {money(totalFiltre, settings.currency)} · {t('À recevoir', 'Receivable')} : {money(resteFiltre, settings.currency)}</span></p><section className="list-card">{filtered.map(i => <div className="invoice-row" key={i.id}><div><strong>{i.client?.nom || t('Client comptant', 'Cash customer')}</strong><small>{i.numeroFacture || `#${i.id}`} · {dateOf(i.dateFacture)}</small></div><div className="align-right"><b>{money(i.totalTTC, settings.currency)}</b><span className={`status ${i.statut}`}>{({ envoyee: t('Envoyée', 'Sent'), payee: t('Payée', 'Paid'), retard: t('En retard', 'Overdue'), annulee: t('Annulée', 'Cancelled') })[i.statut] || i.statut}</span></div></div>)}{!filtered.length && <Empty text={t('Aucune facture récente.', 'No recent invoices.')} secondary={t('Créez une facture pour commencer.', 'Create an invoice to get started.')} />}</section>{open && <Modal title={t('Nouvelle facture', 'New invoice')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={submit}>{!newClient ? <><label>{t('Client', 'Customer')}<select value={client} onChange={e => setClient(e.target.value)} required><option value="">{t('Choisir un client', 'Choose a customer')}</option>{data.clients.map(c => <option key={c.id} value={c.id}>{c.nom}</option>)}</select></label><button type="button" className="text-button" onClick={() => setNewClient(true)}>+ {t('Créer un client sans quitter la facture', 'Create a customer without leaving this invoice')}</button></> : <><label>{t('Nom du nouveau client', 'New customer name')}<input required value={newName} onChange={e => setNewName(e.target.value)} /></label><label>{t('Téléphone WhatsApp', 'WhatsApp phone')}<input required value={newPhone} onChange={e => setNewPhone(e.target.value)} /></label><label>{t('Termes de paiement (jours)', 'Payment terms (days)')}<input type="number" min="0" value={newDelai} onChange={e => setNewDelai(e.target.value)} /></label><button type="button" className="text-button" onClick={() => setNewClient(false)}>{t('Choisir un client existant', 'Choose an existing customer')}</button></>}<div className="sale-items"><div className="sale-items-head"><strong>{t('Articles', 'Items')}</strong><span>{items.length}</span></div>{items.map((item, index) => <fieldset className="sale-item" key={index}><div className="sale-item-title"><strong>{t('Article', 'Item')} {index + 1}</strong>{items.length > 1 && <button type="button" className="remove-item" onClick={() => removeItem(index)} aria-label={t(`Supprimer l’article ${index + 1}`, `Remove item ${index + 1}`)}>×</button>}</div><label>{t('Prestation (facultatif)', 'Service (optional)')}<select value={item.produitId} onChange={e => updateProduct(index, e.target.value)}><option value="">{t('Article libre', 'Free-text item')}</option>{data.products.map(p => <option key={p.id} value={p.id}>{p.nom} · {money(p.prixVente, settings.currency)}</option>)}</select></label><label>{t('Description', 'Description')}<input required value={item.description} onChange={e => updateItem(index, { description: e.target.value })} placeholder={t('Ex. Consultation en gestion', 'E.g. Management consulting')} /></label><div className="item-numbers"><label>{t('Quantité', 'Qty')}<input type="number" min="0.01" step="0.01" required value={item.quantite} onChange={e => updateItem(index, { quantite: e.target.value })} /></label><label>{t('Prix unitaire', 'Unit price')}<input type="number" min="0" step="0.01" required value={item.prixUnitaire} onChange={e => updateItem(index, { prixUnitaire: e.target.value })} /></label><div className="line-subtotal"><span>{t('Sous-total', 'Subtotal')}</span><b>{money(Number(item.quantite || 0) * Number(item.prixUnitaire || 0), settings.currency)}</b></div></div></fieldset>)}<button type="button" className="outline add-item" onClick={addItem}>+ {t('Ajouter un article', 'Add item')}</button></div><div className="form-split"><label>{t('Date de la facture', 'Invoice date')}<input type="date" required value={dateFacture} onChange={e => changeDateFacture(e.target.value)} data-testid="input-invoice-date" /></label><label>{t('Date d’échéance', 'Due date')}<input type="date" value={dateEcheance} onChange={e => { setDateEcheance(e.target.value); setEcheanceTouchee(true); }} data-testid="input-invoice-due-date" /></label></div><label>{t('Paiement reçu maintenant', 'Payment received now')}<input type="number" min="0" step="0.01" value={paid} onChange={e => setPaid(e.target.value)} /></label><label>{t('Mode de paiement', 'Payment method')}<select value={paymentMode} onChange={e => setPaymentMode(e.target.value)}><option value="especes">{t('Espèces', 'Cash')}</option><option value="virement">{t('Virement', 'Bank transfer')}</option><option value="mobile_money">{t('Mobile money (TMoney / Flooz)', 'Mobile money')}</option><option value="carte_bancaire">{t('Carte bancaire', 'Bank card')}</option><option value="cheque">{t('Chèque', 'Cheque')}</option></select></label>{paymentMode === 'cheque' && <><label>{t('Numéro du chèque', 'Cheque number')}<input required value={numeroCheque} onChange={e => setNumeroCheque(e.target.value)} /></label><label>{t('Banque du chèque', 'Cheque bank')}<input value={banqueCheque} onChange={e => setBanqueCheque(e.target.value)} /></label></>}{Number(paid) > 0 && <label>{t('Date du paiement', 'Payment date')}<input type="date" required value={datePaiement} onChange={e => { setDatePaiement(e.target.value); setPaiementTouche(true); }} data-testid="input-invoice-payment-date" /></label>}<div className="form-total"><span>{t('Total hors taxes', 'Total excl. tax')}</span><b>{money(subtotal, settings.currency)}</b></div><div className="form-total"><span>{t('TVA', 'VAT')} ({Number(data.daySummary?.tauxTva ?? 18)} %)</span><b>{money(subtotal * Number(data.daySummary?.tauxTva ?? 18) / 100, settings.currency)}</b></div><div className="form-total"><span>{t('Total TTC', 'Total incl. tax')}</span><b>{money(subtotal * (1 + Number(data.daySummary?.tauxTva ?? 18) / 100), settings.currency)}</b></div><button className="primary wide" type="submit">{t('Enregistrer la facture', 'Save invoice')}</button></form></Modal>}</>;
}

function CustomerModal({ onClose, write, reload, t }) { const [name, setName] = useState(''), [phone, setPhone] = useState(''), [email, setEmail] = useState(''), [adresse, setAdresse] = useState(''), [ville, setVille] = useState(''), [delai, setDelai] = useState(30); const submit = async e => { e.preventDefault(); const result = await write('/clients', { nom: name, telephone: phone, type: 'particulier', email: email || undefined, adresse: adresse || undefined, ville: ville || undefined, delaiPaiement: Number(delai) || 30 }); if (result?.failed) return; onClose(); reload(); }; return <Modal title={t('Nouveau client', 'New customer')} onClose={onClose}><form className="lite-form" onSubmit={submit}><label>{t('Nom complet', 'Full name')}<input autoFocus required value={name} onChange={e => setName(e.target.value)} /></label><label>{t('Téléphone WhatsApp', 'WhatsApp phone')}<input required value={phone} onChange={e => setPhone(e.target.value)} placeholder="+225 07 00 00 00 00" /></label><label>{t('Courriel (facultatif)', 'Email (optional)')}<input type="email" value={email} onChange={e => setEmail(e.target.value)} /></label><label>{t('Adresse (facultatif)', 'Address (optional)')}<input value={adresse} onChange={e => setAdresse(e.target.value)} /></label><label>{t('Ville (facultatif)', 'City (optional)')}<input value={ville} onChange={e => setVille(e.target.value)} /></label><label>{t('Termes de paiement (jours)', 'Payment terms (days)')}<input type="number" min="0" value={delai} onChange={e => setDelai(e.target.value)} /></label><button className="primary wide">{t('Créer le client', 'Create customer')}</button></form></Modal>; }
function Expenses({ data, settings, t, write, reload }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ montant: '', description: '', modePaiement: 'especes', dateDepense: today() });
  const triees = [...(data.expenses || [])].sort((a, b) => String(b.dateDepense || '').localeCompare(String(a.dateDepense || '')));
  const totalDepenses = (data.expenses || []).reduce((s, x) => s + Number(x.montant || 0), 0);
  const submit = async (event) => {
    event.preventDefault();
    const result = await write('/depenses/lite-create', {
      montant: Number(form.montant),
      dateDepense: form.dateDepense,
      description: form.description,
      modePaiement: form.modePaiement,
    });
    if (result?.failed) return;
    setOpen(false);
    setForm({ montant: '', description: '', modePaiement: 'especes', dateDepense: today() });
    reload();
  };
  return <>
    <PageHead eyebrow={t('Sorties', 'Outgoings')} title={t('Dépenses', 'Expenses')} action={<button className="primary" onClick={() => setOpen(true)}>+ {t('Nouvelle dépense', 'New expense')}</button>} />
    <p className="list-total"><span>{data.expenses.length} {t('dépense(s)', 'expense(s)')}</span><span>{t('Total', 'Total')} : {money(totalDepenses, settings.currency)}</span></p>
    <section className="list-card">
      {triees.map((expense) => <div className="invoice-row" key={expense.id}>
        <div><strong>{expense.description || t('Dépense', 'Expense')}</strong><small>{dateOf(expense.dateDepense)} · {expense.statut || t('En attente', 'Pending')}</small></div>
        <b className="debt-amount">− {money(expense.montant, settings.currency)}</b>
      </div>)}
      {!data.expenses.length && <Empty text={t('Aucune dépense enregistrée.', 'No expenses recorded.')} secondary={t('Ajoutez une sortie pour la retrouver ici.', 'Add an outgoing to see it here.')} />}
    </section>
    <EmployeesSection t={t} />
    {open && <Modal title={t('Nouvelle dépense', 'New expense')} onClose={() => setOpen(false)}>
      <form className="lite-form" onSubmit={submit}>
        <label>{t('Description', 'Description')}<input autoFocus required value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder={t('Transport, achat, loyer…', 'Transport, supplies, rent…')} /></label>
        <label>{t('Montant', 'Amount')}<input type="number" min="1" required value={form.montant} onChange={(event) => setForm({ ...form, montant: event.target.value })} /></label>
        <label>{t('Date de la dépense', 'Expense date')}<input type="date" required value={form.dateDepense} onChange={(event) => setForm({ ...form, dateDepense: event.target.value })} data-testid="input-expense-date" /></label>
        <label>{t('Mode de paiement', 'Payment method')}<select value={form.modePaiement} onChange={(event) => setForm({ ...form, modePaiement: event.target.value })}><option value="especes">{t('Espèces', 'Cash')}</option><option value="banque">{t('Banque / virement', 'Bank / transfer')}</option></select></label>
        <button className="primary wide">{t('Enregistrer', 'Save expense')}</button>
      </form>
    </Modal>}
  </>;
}
function EmployeesSection({ t }) {
  const [employes, setEmployes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const [form, setForm] = useState({ nom: '', prenom: '', telephone: '', email: '', poste: '', userId: '', dateEmbauche: today() });
  const [utilisateurs, setUtilisateurs] = useState([]);
  useEffect(() => { api.get('/entreprise/utilisateurs').then((r) => setUtilisateurs(r.utilisateurs || [])).catch(() => {}); }, []);
  const loadEmployes = useCallback(async () => {
    setError('');
    try {
      const res = await api.get('/depenses/employes/list');
      setEmployes(unwrap(res));
    } catch (e) {
      setError(e?.message || t('Impossible de charger les employés.', 'Could not load employees.'));
    } finally {
      setLoading(false);
    }
  }, [t]);
  useEffect(() => { loadEmployes(); }, [loadEmployes]);
  const startNew = () => { setForm({ nom: '', prenom: '', telephone: '', email: '', poste: '', userId: '', dateEmbauche: today() }); setOpen('new'); };
  const startEdit = (employe) => { setForm({ nom: employe.nom || '', prenom: employe.prenom || '', telephone: employe.telephone || '', email: employe.email || '', poste: employe.poste || '', userId: employe.userId ? String(employe.userId) : '', dateEmbauche: dateOf(employe.dateEmbauche) }); setOpen(employe); };
  const submit = async (event) => {
    event.preventDefault();
    setError('');
    try {
      const payload = { ...form, userId: form.userId ? Number(form.userId) : null };
      if (open === 'new') await api.post('/depenses/employes', payload);
      else await api.put(`/depenses/employes/${open.id}`, payload);
      setOpen(null);
      await loadEmployes();
    } catch (e) {
      setError(e?.message || t('Impossible d’enregistrer l’employé.', 'Could not save the employee.'));
    }
  };
  const remove = async (employe) => {
    if (!window.confirm(t(`Retirer ${employe.prenom || ''} ${employe.nom || ''} de la liste des employés ?`, `Remove ${employe.prenom || ''} ${employe.nom || ''} from the employee list?`))) return;
    setError('');
    try {
      await api.delete(`/depenses/employes/${employe.id}`);
      await loadEmployes();
    } catch (e) {
      setError(e?.message || t('Impossible de retirer l’employé.', 'Could not remove the employee.'));
    }
  };
  return <>
    <div className="section-title"><h2>{t('Employés', 'Employees')}</h2><span>{employes.length} {t('employé(s)', 'employee(s)')}</span></div>
    <section className="list-card">
      {employes.map((employe) => <div className="debt-row" key={employe.id}>
        <div className="avatar small">{(employe.prenom || employe.nom || '?').slice(0, 1)}</div>
        <div className="grow"><strong>{employe.prenom} {employe.nom}</strong><small>{[employe.poste, employe.telephone, employe.dateEmbauche ? `${t('embauché le', 'hired')} ${dateOf(employe.dateEmbauche)}` : ''].filter(Boolean).join(' · ') || t('Sans poste', 'No role')}</small></div>
        <button className="text-button" onClick={() => startEdit(employe)}>{t('Modifier', 'Edit')}</button>
        <button className="text-button" onClick={() => remove(employe)}>{t('Retirer', 'Remove')}</button>
      </div>)}
      {!loading && !employes.length && <Empty text={t('Aucun employé enregistré.', 'No employee recorded.')} secondary={t('Ajoutez vos employés pour les retrouver sur les notes de frais.', 'Add your employees to find them on expense reports.')} />}
    </section>
    <button className="outline" style={{ width: '100%', marginTop: 12 }} onClick={startNew}>+ {t('Nouvel employé', 'New employee')}</button>
    {error && <p className="install-help">{error}</p>}
    {open && <Modal title={open === 'new' ? t('Nouvel employé', 'New employee') : t('Modifier l’employé', 'Edit employee')} onClose={() => setOpen(null)}>
      <form className="lite-form" onSubmit={submit}>
        <div className="form-split">
          <label>{t('Prénom', 'First name')}<input autoFocus required value={form.prenom} onChange={(e) => setForm({ ...form, prenom: e.target.value })} /></label>
          <label>{t('Nom', 'Last name')}<input required value={form.nom} onChange={(e) => setForm({ ...form, nom: e.target.value })} /></label>
        </div>
        <label>{t('Téléphone', 'Phone')}<input value={form.telephone} onChange={(e) => setForm({ ...form, telephone: e.target.value })} /></label>
        <label>{t('Email', 'Email')}<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
        <label>{t('Date d’embauche', 'Hire date')}<input type="date" value={form.dateEmbauche} onChange={(e) => setForm({ ...form, dateEmbauche: e.target.value })} data-testid="input-employee-hire-date" /></label>
        <label>{t('Poste', 'Role')}<input value={form.poste} onChange={(e) => setForm({ ...form, poste: e.target.value })} placeholder={t('Ex. Vendeuse, chauffeur…', 'E.g. Salesperson, driver…')} /></label>
        <label>{t('Compte utilisateur lié (facultatif)', 'Linked user account (optional)')}<select value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })}><option value="">{t('Aucun compte lié', 'No linked account')}</option>{utilisateurs.map((u) => <option key={u.id} value={u.id}>{[u.prenom, u.nom].filter(Boolean).join(' ') || u.username || u.email}</option>)}</select></label>
        <button className="primary wide">{open === 'new' ? t('Ajouter l’employé', 'Add employee') : t('Enregistrer', 'Save')}</button>
      </form>
    </Modal>}
  </>;
}
function Prestations({ data, settings, t, write, reload }) { const [open, setOpen] = useState(false), [form, setForm] = useState({ nom: '', reference: '', prixVente: '' }); const create = async e => { e.preventDefault(); const result = await write('/produits', { nom: form.nom, reference: form.reference || undefined, prixVente: Number(form.prixVente) }); if (result?.failed) return; setOpen(false); setForm({ nom: '', reference: '', prixVente: '' }); reload(); }; const remove = async (id) => { try { await api.delete(`/produits/${id}`); reload(); } catch (err) { setOpen(false); } }; return <><div className="search-row"><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouvelle prestation', 'New service')}</button></div><p className="list-total"><span>{data.products.length} {t('prestation(s)', 'service(s)')}</span></p><section className="list-card">{data.products.map(p => { return <div className="stock-row" key={p.id}><div><strong>{p.nom}</strong><small>{p.reference || t('Sans référence', 'No reference')} · {money(p.prixVente, settings.currency)}</small></div><button className="outline" onClick={() => remove(p.id)}>{t('Supprimer', 'Delete')}</button></div>; })}{!data.products.length && <Empty text={t('Ajoutez votre première prestation.', 'Add your first service.')} secondary={t('Créez une prestation avec son tarif pour la facturer.', 'Create a service with its rate to invoice it.')} />}</section>{open && <Modal title={t('Nouvelle prestation', 'New service')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={create}><label>{t('Nom', 'Name')}<input autoFocus required value={form.nom} onChange={e => setForm({ ...form, nom: e.target.value })} /></label><label>{t('Référence (facultatif)', 'Reference (optional)')}<input value={form.reference} onChange={e => setForm({ ...form, reference: e.target.value })} /></label><label>{t('Tarif', 'Rate')}<input type="number" min="0" value={form.prixVente} onChange={e => setForm({ ...form, prixVente: e.target.value })} /></label><button className="primary wide">{t('Créer la prestation', 'Create service')}</button></form></Modal>}</>; }

// Barre d'onglets d'un module (restructuration Lite, 3 déc. 2026, Cap ;
// refonte desktop 3 déc. 2026 : icône + compteur). Chaque onglet est
// [id, libellé, icône, compteur] — le compteur ne s'affiche que s'il est
// supérieur à 0 et vient des données déjà chargées par le module
// (aucun nouvel appel API).
function Tabs({ tabs, active, onChange }) {
  return <div className="module-tabs" role="tablist">{tabs.map(([id, label, icon, count]) => <button key={id} role="tab" aria-selected={active === id} className={active === id ? 'active' : ''} onClick={() => onChange(id)}>{icon ? <i className="tab-icon" aria-hidden="true">{icon}</i> : null}<span>{label}</span>{Number(count) > 0 ? <span className="tab-count">{count}</span> : null}</button>)}</div>;
}

// Module Client (restructuration Lite, 3 déc. 2026 ; fusion « Compte client »
// 3 déc. 2026, Cap) : les fonctionnalités client sont des onglets,
// Prestation est un sous-module (onglet). Un seul onglet « Compte client »
// (relevé, soldes dus, encaissement, relance, analyse) — l'ancien onglet
// « Comptes à recevoir » y est fusionné. Vocabulaire : « compte à recevoir »,
// jamais « dette » côté client ; « Encaisser » est une action, pas un onglet.
function ClientModule({ initialTab, data, rawData, settings, t, write, reload, notify }) {
  const [tab, setTab] = useState(initialTab === 'comptes-a-recevoir' ? 'compte-client' : (initialTab || 'clients'));
  // Compteurs des onglets (données déjà chargées, aucun nouvel appel) :
  // clients avec un solde à recevoir, reçus du jour.
  const impayes = useMemo(() => {
    const ids = new Set();
    (rawData.invoices || []).forEach(i => { const id = i.clientId || i.client?.id; if (id && Number(i.soldeRestant || 0) > 0) ids.add(id); });
    return ids.size;
  }, [rawData.invoices]);
  const recusDuJour = useMemo(() => (data.invoices || []).filter(i => dateOf(i.dateFacture) === today()).length, [data.invoices]);
  const tabs = [
    ['clients', t('Clients', 'Customers'), '◍', (rawData.clients || []).length],
    ['factures', t('Factures', 'Invoices'), '▤', (rawData.invoices || []).length],
    ['compte-client', t('Compte client', 'Customer account'), '◎', impayes],
    ['prestations', t('Prestations', 'Services'), '✦', (rawData.products || []).length],
    ['recus', t('Reçus', 'Receipts'), '⎙', recusDuJour],
    ['rapports', t('Rapports', 'Reports'), '▦', null]
  ];
  return <><PageHead eyebrow={t('Clients & ventes', 'Customers & sales')} title={(tabs.find(([id]) => id === tab) || tabs[0])[1]} /><Tabs tabs={tabs} active={tab} onChange={setTab} />
    {tab === 'clients' && <ClientsList data={rawData} settings={settings} t={t} write={write} reload={reload} />}
    {tab === 'factures' && <Sales data={data} settings={settings} t={t} write={write} reload={reload} notify={notify} />}
    {tab === 'prestations' && <Prestations data={data} settings={settings} t={t} write={write} reload={reload} />}
    {tab === 'compte-client' && <AccountingAccountsPage clients={rawData.clients} invoices={rawData.invoices} settings={settings} t={t} onChanged={reload} />}
    {tab === 'recus' && <LiteReports data={data} settings={settings} t={t} />}
    {tab === 'rapports' && <ClientReports settings={settings} t={t} />}
  </>;
}

function ClientsList({ data, settings, t, write, reload }) {
  const [open, setOpen] = useState(false), [q, setQ] = useState('');
  const soldeParClient = useMemo(() => {
    const map = {};
    data.invoices.forEach(i => { const id = i.clientId || i.client?.id; if (id) map[id] = (map[id] || 0) + Number(i.soldeRestant || 0); });
    return map;
  }, [data.invoices]);
  const totalARecevoir = Object.values(soldeParClient).reduce((s, v) => s + Number(v || 0), 0);
  const clients = data.clients.filter(c => !q || (c.nom || '').toLowerCase().includes(q.toLowerCase()));
  return <><div className="search-row"><input value={q} onChange={e => setQ(e.target.value)} placeholder={t('Rechercher un client', 'Search a customer')} /><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouveau client', 'New customer')}</button></div><p className="list-total"><span>{clients.length} {t('client(s)', 'customer(s)')}</span><span>{t('À recevoir', 'Receivable')} : {money(totalARecevoir, settings.currency)}</span></p><section className="list-card">{clients.map(c => <div className="debt-row" key={c.id}><div className="avatar small">{(c.nom || '?').slice(0, 1)}</div><div className="grow"><strong>{c.nom}</strong><small>{[c.telephone, c.email, c.ville].filter(Boolean).join(' · ')}</small></div><div className="align-right"><b>{money(soldeParClient[c.id] || 0, settings.currency)}</b><small>{t('à recevoir', 'receivable')}</small></div><span className="muted">{t('Délai', 'Terms')} : {c.delaiPaiement ?? 30} {t('j', 'd')}</span></div>)}{!clients.length && <Empty text={t('Aucun client.', 'No customers.')} secondary={t('Ajoutez votre premier client pour le retrouver ici.', 'Add your first customer to see them here.')} />}</section>{open && <CustomerModal onClose={() => setOpen(false)} write={write} reload={reload} t={t} />}</>;
}

// Rapports client : relevé du solde dû par client (endpoint existant
// GET /api/clients/comptes-a-recevoir).
function ClientReports({ settings, t }) {
  const [report, setReport] = useState(null), [loading, setLoading] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.get('/clients/comptes-a-recevoir').then((r) => { if (active) { setReport(r.data || r); setLoading(false); } }).catch((e) => { if (active) { setError(e.message || 'Erreur'); setLoading(false); } });
    return () => { active = false; };
  }, []);
  if (loading) return <p className="muted">{t('Chargement du relevé…', 'Loading statement…')}</p>;
  if (error) return <div className="lite-error">{error}</div>;
  const resume = report?.resume || {};
  const clients = report?.clients || [];
  return <><section className="metric-grid"><Metric label={t('Total à recevoir', 'Total receivable')} value={money(resume.totalGeneral || 0, settings.currency)} tone="coral" /><Metric label={t('En retard', 'Overdue')} value={money(resume.totalEnRetard || 0, settings.currency)} tone="ink" /><Metric label={t('0–30 jours', '0–30 days')} value={money(resume.total0a30 || 0, settings.currency)} tone="sand" /><Metric label={t('31–60 jours', '31–60 days')} value={money(resume.total31a60 || 0, settings.currency)} tone="mint" /><Metric label={t('61–90 jours', '61–90 days')} value={money(resume.total61a90 || 0, settings.currency)} tone="sand" /><Metric label={t('+90 jours', '90+ days')} value={money(resume.totalPlus90 || 0, settings.currency)} tone="ink" /></section><section className="list-card" style={{ marginTop: 16 }}>{clients.map(c => <div className="debt-row" key={c.id}><div className="avatar small">{(c.nom || '?').slice(0, 1)}</div><div className="grow"><strong>{c.nom}</strong><small>{c.telephone || ''}</small></div><div className="align-right"><b>{money(c.totalDu || 0, settings.currency)}</b><small>{c.enRetard > 0 ? `${t('dont', 'incl.')} ${money(c.enRetard, settings.currency)} ${t('en retard', 'overdue')}` : t('à jour', 'up to date')}</small></div></div>)}{!clients.length && <Empty text={t('Aucun solde dû.', 'No balance due.')} />}</section></>;
}

// Module Fournisseur (restructuration Lite, 3 déc. 2026) : le décaissement
// (payer le fournisseur) est une fonctionnalité du Fournisseur, pas de la
// Trésorerie. La saisie par photo est une fonctionnalité ici, pas un module.
function FournisseurModule({ initialTab, data, settings, t, write, reload, notify, goTo }) {
  const [tab, setTab] = useState(initialTab || 'fournisseurs');
  const [fournisseurs, setFournisseurs] = useState([]);
  const [factures, setFactures] = useState([]);
  const [selectedFacture, setSelectedFacture] = useState(null);
  const [loadError, setLoadError] = useState('');
  const loadFournisseurs = useCallback(async () => {
    try {
      const r = await api.get('/fournisseurs', { limit: 100 });
      setFournisseurs(r.data || r || []);
    } catch (e) { setLoadError(e?.message || 'Impossible de charger les fournisseurs.'); }
  }, []);
  const loadFactures = useCallback(async () => {
    try {
      const r = await api.get('/achats/factures', { limit: 100 });
      // Forme plate normalisée (voir normalizeAchat) : chaque ligne a
      // directement id, numeroFacture, statut, soldeRestant, fournisseur.
      setFactures((r.data || r || []).map(normalizeAchat).filter(Boolean));
    } catch (e) { setLoadError(e?.message || 'Impossible de charger les factures fournisseurs.'); }
  }, []);
  useEffect(() => { loadFournisseurs(); loadFactures(); }, [loadFournisseurs, loadFactures]);
  const aPayer = useMemo(() => factures.filter(f => f.statut === 'validee' && Number(f.soldeRestant || 0) > 0).length, [factures]);
  const tabs = [
    ['fournisseurs', t('Fournisseurs', 'Suppliers'), '▣', fournisseurs.length],
    ['factures', t('Factures', 'Invoices'), '▤', factures.length],
    ['decaissements', t('Décaissements', 'Payments'), '↧', aPayer],
    ['releves', t('Relevés', 'Statements'), '▦', null],
    ['saisie-photo', t('Saisie par photo', 'Photo entry'), '▧', null]
  ];
  const payerFacture = (f) => { setSelectedFacture(f); setTab('decaissements'); };
  return <><PageHead eyebrow={t('Achats & fournisseurs', 'Purchases & suppliers')} title={(tabs.find(([id]) => id === tab) || tabs[0])[1]} /><Tabs tabs={tabs} active={tab} onChange={setTab} />{loadError && <div className="lite-error" role="alert"><span>{loadError}</span> <button className="text-button" type="button" onClick={() => { setLoadError(''); loadFournisseurs(); loadFactures(); }}>{t('Réessayer', 'Retry')}</button></div>}
    {tab === 'fournisseurs' && <FournisseursList fournisseurs={fournisseurs} settings={settings} t={t} reload={loadFournisseurs} notify={notify} />}
    {tab === 'factures' && <FacturesFournisseur factures={factures} fournisseurs={fournisseurs} settings={settings} t={t} reload={loadFactures} notify={notify} onPayer={payerFacture} />}
    {tab === 'decaissements' && <Decaissements factures={factures} selectedFacture={selectedFacture} onSelected={setSelectedFacture} settings={settings} t={t} reload={loadFactures} notify={notify} />}
    {tab === 'releves' && <RelevesFournisseur fournisseurs={fournisseurs} settings={settings} t={t} notify={notify} />}
    {tab === 'saisie-photo' && <AiAssistant settings={settings} t={t} notify={notify} reload={reload} setPage={(p) => goTo && goTo(p)} />}
  </>;
}

function FournisseursList({ fournisseurs, settings, t, reload, notify }) {
  const [open, setOpen] = useState(false), [q, setQ] = useState('');
  const [form, setForm] = useState({ raisonSociale: '', contactPrincipal: '', email: '', telephone: '', adresse: '', categorie: '', delaiPaiement: 30 });
  const submit = async (e) => {
    e.preventDefault();
    try {
      await api.post('/fournisseurs', { ...form, delaiPaiement: Number(form.delaiPaiement) || 30 });
      notify(t('Fournisseur créé', 'Supplier created'));
      setOpen(false); setForm({ raisonSociale: '', contactPrincipal: '', email: '', telephone: '', adresse: '', categorie: '', delaiPaiement: 30 });
      reload();
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  const list = fournisseurs.filter(f => !q || (f.raisonSociale || '').toLowerCase().includes(q.toLowerCase()));
  const totalAPayer = list.reduce((s, f) => s + Number(f.soldeDu || 0), 0);
  return <><div className="search-row"><input value={q} onChange={e => setQ(e.target.value)} placeholder={t('Rechercher un fournisseur', 'Search a supplier')} /><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouveau fournisseur', 'New supplier')}</button></div><p className="list-total"><span>{list.length} {t('fournisseur(s)', 'supplier(s)')}</span><span>{t('À payer', 'Payable')} : {money(totalAPayer, settings.currency)}</span></p><section className="list-card">{list.map(f => <div className="debt-row" key={f.id}><div className="avatar small">{(f.raisonSociale || '?').slice(0, 1)}</div><div className="grow"><strong>{f.raisonSociale}</strong><small>{[f.telephone, f.email, f.categorie].filter(Boolean).join(' · ')}</small></div><div className="align-right"><b>{money(f.soldeDu || 0, settings.currency)}</b><small>{t('à payer', 'payable')}</small></div><span className="muted">{t('Délai', 'Terms')} : {f.delaiPaiement ?? 30} {t('j', 'd')}</span></div>)}{!list.length && <Empty text={t('Aucun fournisseur.', 'No suppliers.')} secondary={t('Ajoutez votre premier fournisseur pour le retrouver ici.', 'Add your first supplier to see them here.')} />}</section>{open && <Modal title={t('Nouveau fournisseur', 'New supplier')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={submit}><label>{t('Raison sociale', 'Company name')}<input autoFocus required value={form.raisonSociale} onChange={e => setForm({ ...form, raisonSociale: e.target.value })} /></label><label>{t('Contact principal', 'Main contact')}<input value={form.contactPrincipal} onChange={e => setForm({ ...form, contactPrincipal: e.target.value })} /></label><label>{t('Téléphone', 'Phone')}<input value={form.telephone} onChange={e => setForm({ ...form, telephone: e.target.value })} /></label><label>{t('Courriel (facultatif)', 'Email (optional)')}<input type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></label><label>{t('Adresse (facultatif)', 'Address (optional)')}<input value={form.adresse} onChange={e => setForm({ ...form, adresse: e.target.value })} /></label><label>{t('Catégorie (facultatif)', 'Category (optional)')}<input value={form.categorie} onChange={e => setForm({ ...form, categorie: e.target.value })} /></label><label>{t('Termes de paiement (jours)', 'Payment terms (days)')}<input type="number" min="0" value={form.delaiPaiement} onChange={e => setForm({ ...form, delaiPaiement: e.target.value })} /></label><button className="primary wide">{t('Créer le fournisseur', 'Create supplier')}</button></form></Modal>}</>;
}

function FacturesFournisseur({ factures, fournisseurs, settings, t, reload, notify, onPayer }) {
  const [open, setOpen] = useState(false), [q, setQ] = useState(''), [statut, setStatut] = useState('toutes');
  const [form, setForm] = useState({ fournisseurId: '', numeroFactureFournisseur: '', dateFacture: today(), dateEcheance: today(), notes: '' });
  const [items, setItems] = useState([{ description: '', quantite: 1, prixUnitaire: 0 }]);
  const updateItem = (index, changes) => setItems(current => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...changes } : item));
  const submit = async (e) => {
    e.preventDefault();
    if (!form.fournisseurId || items.some(i => !i.description.trim() || Number(i.quantite) <= 0 || Number(i.prixUnitaire) < 0)) return;
    try {
      await api.post('/achats/factures', { fournisseurId: Number(form.fournisseurId), numeroFactureFournisseur: form.numeroFactureFournisseur || undefined, dateFacture: form.dateFacture, dateEcheance: form.dateEcheance, notes: form.notes || undefined, items: items.map(i => ({ description: i.description, quantite: Number(i.quantite), prixUnitaire: Number(i.prixUnitaire), remise: 0 })) });
      notify(t('Facture fournisseur enregistrée et comptabilisée', 'Supplier invoice recorded and posted'));
      setOpen(false); setItems([{ description: '', quantite: 1, prixUnitaire: 0 }]); reload();
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  const rows = (factures || []).filter(f => (!q || (f.fournisseur?.raisonSociale || '').toLowerCase().includes(q.toLowerCase()) || (f.numeroFacture || '').toLowerCase().includes(q.toLowerCase())) && (statut === 'toutes' || (statut === 'a-payer' ? (f.statut === 'validee' && Number(f.soldeRestant || 0) > 0) : f.statut === statut)));
  const totalTTC = rows.reduce((s, f) => s + Number(f.totalTTC || 0), 0);
  const resteAPayer = rows.reduce((s, f) => s + Number(f.soldeRestant || 0), 0);
  return <><div className="search-row"><input value={q} onChange={e => setQ(e.target.value)} placeholder={t('Rechercher un fournisseur ou une facture', 'Search a supplier or invoice')} /><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouvelle facture fournisseur', 'New supplier invoice')}</button></div><div className="filter-chips" role="group" aria-label={t('Filtrer par statut', 'Filter by status')}>{[['toutes', t('Toutes', 'All')], ['a-payer', t('À payer', 'To pay')], ['payee', t('Payées', 'Paid')]].map(([id, label]) => <button key={id} type="button" className={statut === id ? 'chip active' : 'chip'} onClick={() => setStatut(id)}>{label}</button>)}</div><p className="list-total"><span>{rows.length} {t('facture(s)', 'invoice(s)')}</span><span>{t('Total TTC', 'Total incl. tax')} : {money(totalTTC, settings.currency)} · {t('Reste à payer', 'Remaining to pay')} : {money(resteAPayer, settings.currency)}</span></p><section className="list-card">{rows.map(f => <div className="invoice-row" key={f.id}><div><strong>{f.fournisseur?.raisonSociale || t('Fournisseur inconnu', 'Unknown supplier')}</strong><small>{f.numeroFacture} · {dateOf(f.dateFacture)}</small></div><div className="align-right"><b>{money(f.totalTTC, settings.currency)}</b><span className={`status ${f.statut}`}>{({ validee: t('Comptabilisée', 'Posted'), payee: t('Payée', 'Paid'), partiellement_payee: t('Partiellement payée', 'Partly paid'), annulee: t('Annulée', 'Cancelled') })[f.statut] || f.statut}</span><small>{t('Reste', 'Remaining')} : {money(f.soldeRestant, settings.currency)}</small></div><div>{f.statut === 'validee' && Number(f.soldeRestant) > 0 && <button className="outline" onClick={() => onPayer(f)}>{t('Payer', 'Pay')}</button>}</div></div>)}{!rows.length && <Empty text={t('Aucune facture fournisseur.', 'No supplier invoices.')} secondary={t('Créez une facture fournisseur pour la retrouver ici.', 'Create a supplier invoice to see it here.')} />}</section>{open && <Modal title={t('Nouvelle facture fournisseur', 'New supplier invoice')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={submit}><label>{t('Fournisseur', 'Supplier')}<select required value={form.fournisseurId} onChange={e => setForm({ ...form, fournisseurId: e.target.value })}><option value="">{t('Choisir un fournisseur', 'Choose a supplier')}</option>{fournisseurs.map(f => <option key={f.id} value={f.id}>{f.raisonSociale}</option>)}</select></label><label>{t('N° de facture du fournisseur (facultatif)', 'Supplier invoice no. (optional)')}<input value={form.numeroFactureFournisseur} onChange={e => setForm({ ...form, numeroFactureFournisseur: e.target.value })} /></label><label>{t('Date de la facture', 'Invoice date')}<input type="date" required value={form.dateFacture} onChange={e => setForm({ ...form, dateFacture: e.target.value })} /></label><label>{t('Date d’échéance', 'Due date')}<input type="date" value={form.dateEcheance} onChange={e => setForm({ ...form, dateEcheance: e.target.value })} /></label><div className="sale-items"><div className="sale-items-head"><strong>{t('Lignes', 'Lines')}</strong><span>{items.length}</span></div>{items.map((item, index) => <fieldset className="sale-item" key={index}><label>{t('Description', 'Description')}<input required value={item.description} onChange={e => updateItem(index, { description: e.target.value })} /></label><div className="item-numbers"><label>{t('Quantité', 'Qty')}<input type="number" min="0.01" step="0.01" required value={item.quantite} onChange={e => updateItem(index, { quantite: e.target.value })} /></label><label>{t('Prix unitaire', 'Unit price')}<input type="number" min="0" step="0.01" required value={item.prixUnitaire} onChange={e => updateItem(index, { prixUnitaire: e.target.value })} /></label></div></fieldset>)}<button type="button" className="outline add-item" onClick={() => setItems(current => [...current, { description: '', quantite: 1, prixUnitaire: 0 }])}>+ {t('Ajouter une ligne', 'Add line')}</button></div><label>{t('Notes (facultatif)', 'Notes (optional)')}<input value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} /></label><button className="primary wide">{t('Enregistrer et comptabiliser', 'Record and post')}</button></form></Modal>}</>;
}

function Decaissements({ factures, selectedFacture, onSelected, settings, t, reload, notify }) {
  const [montant, setMontant] = useState('');
  const [mode, setMode] = useState('virement');
  const [reference, setReference] = useState('');
  const [datePaiement, setDatePaiement] = useState(today());
  const [numeroCheque, setNumeroCheque] = useState('');
  const [banqueCheque, setBanqueCheque] = useState('');
  const [historique, setHistorique] = useState([]);
  useEffect(() => {
    let active = true;
    api.get('/fournisseurs/detail/paiements').then((r) => { if (active) setHistorique(Array.isArray(r) ? r : (r.data || [])); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const payables = factures.filter(f => f.statut === 'validee' && Number(f.soldeRestant) > 0);
  const facture = selectedFacture || null;
  const submit = async (e) => {
    e.preventDefault();
    if (!facture || !montant || Number(montant) <= 0) return;
    try {
      const result = await api.post(`/achats/factures/${facture.id}/paiement`, { montant: Number(montant), modePaiement: mode, reference: reference || undefined, datePaiement, ...(mode === 'cheque' ? { numeroCheque, banqueCheque } : {}) });
      // Bug D : sans compte bancaire désigné, aucun mouvement de
      // trésorerie n'est enregistré — l'avertissement du serveur est
      // affiché à la place du message de succès.
      notify(result?.tresorerie?.avertissement || t('Décaissement enregistré', 'Payment recorded'));
      setMontant(''); setReference(''); setNumeroCheque(''); setBanqueCheque(''); onSelected(null); reload();
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  return <><form className="lite-form" onSubmit={submit}><label>{t('Facture à payer', 'Invoice to pay')}<select required value={facture?.id || ''} onChange={e => { const found = payables.find(f => String(f.id) === e.target.value); onSelected(found || null); }}><option value="">{t('Choisir une facture validée', 'Choose a validated invoice')}</option>{payables.map(f => <option key={f.id} value={f.id}>{f.numeroFacture} · {f.fournisseur?.raisonSociale || ''} · {t('reste', 'remaining')} {money(f.soldeRestant, settings.currency)}</option>)}</select></label><label>{t('Montant', 'Amount')}<input type="number" min="1" step="0.01" required value={montant} onChange={e => setMontant(e.target.value)} /></label><label>{t('Mode de paiement', 'Payment method')}<select value={mode} onChange={e => setMode(e.target.value)}><option value="especes">{t('Espèces', 'Cash')}</option><option value="virement">{t('Virement', 'Bank transfer')}</option><option value="mobile_money">{t('Mobile money (TMoney / Flooz)', 'Mobile money')}</option><option value="carte_bancaire">{t('Carte bancaire', 'Bank card')}</option><option value="cheque">{t('Chèque', 'Cheque')}</option></select></label>{mode === 'cheque' && <><label>{t('Numéro du chèque', 'Cheque number')}<input required value={numeroCheque} onChange={e => setNumeroCheque(e.target.value)} /></label><label>{t('Banque du chèque', 'Cheque bank')}<input value={banqueCheque} onChange={e => setBanqueCheque(e.target.value)} /></label></>}<label>{t('Référence (facultatif)', 'Reference (optional)')}<input value={reference} onChange={e => setReference(e.target.value)} /></label><label>{t('Date du paiement', 'Payment date')}<input type="date" required value={datePaiement} onChange={e => setDatePaiement(e.target.value)} /></label><button className="primary wide">{t('Enregistrer le décaissement', 'Record payment')}</button></form><h2 className="subheading">{t('Derniers décaissements', 'Recent payments')}</h2><section className="list-card">{historique.slice(0, 8).map(p => <div className="invoice-row" key={p.id}><div><strong>{p.fournisseur}</strong><small>{dateOf(p.date)} · {p.modePaiement}{p.reference ? ` · ${p.reference}` : ''}</small></div><div className="align-right"><b>{money(p.montant, settings.currency)}</b></div></div>)}{!historique.length && <Empty text={t('Aucun décaissement enregistré.', 'No payments recorded.')} />}</section></>;
}

function RelevesFournisseur({ fournisseurs, settings, t, notify }) {
  const [fournisseurId, setFournisseurId] = useState('');
  const [dateDebut, setDateDebut] = useState(() => { const d = new Date(); return `${d.getFullYear()}-01-01`; });
  const [dateFin, setDateFin] = useState(today());
  const [releve, setReleve] = useState(null);
  const generer = async (e) => {
    e.preventDefault();
    if (!fournisseurId) return;
    try {
      const r = await api.post('/fournisseurs/etat-compte', { fournisseurId: Number(fournisseurId), dateDebut, dateFin });
      setReleve(r.data || r);
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  const envoyer = async () => {
    if (!releve) return;
    try { await api.post('/fournisseurs/etat-compte/email', { fournisseurId: Number(fournisseurId), dateDebut, dateFin }); notify(t('Relevé envoyé par courriel', 'Statement sent by email')); } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  return <><form className="lite-form" onSubmit={generer}><label>{t('Fournisseur', 'Supplier')}<select required value={fournisseurId} onChange={e => setFournisseurId(e.target.value)}><option value="">{t('Choisir un fournisseur', 'Choose a supplier')}</option>{fournisseurs.map(f => <option key={f.id} value={f.id}>{f.raisonSociale}</option>)}</select></label><div className="form-split"><label>{t('Du', 'From')}<input type="date" required value={dateDebut} onChange={e => setDateDebut(e.target.value)} /></label><label>{t('Au', 'To')}<input type="date" required value={dateFin} onChange={e => setDateFin(e.target.value)} /></label></div><button className="primary wide">{t('Générer le relevé', 'Generate statement')}</button></form>{releve && <><section className="metric-grid" style={{ marginTop: 16 }}><Metric label={t('Total facturé (TTC)', 'Total billed (incl. tax)')} value={money(releve.totalFacture || 0, settings.currency)} tone="coral" /><Metric label={t('Total payé', 'Total paid')} value={money(releve.totalPaye || 0, settings.currency)} tone="mint" /><Metric label={t('Solde dû', 'Balance due')} value={money(releve.solde || 0, settings.currency)} tone="ink" /></section><section className="list-card" style={{ marginTop: 16 }}>{(releve.factures || []).map(f => <div className="invoice-row" key={f.id}><div><strong>{f.numeroFacture || `#${f.id}`}</strong><small>{dateOf(f.dateFacture)}</small></div><div className="align-right"><b>{money(f.totalTTC, settings.currency)}</b></div></div>)}{!(releve.factures || []).length && <Empty text={t('Aucune facture sur la période.', 'No invoices in this period.')} />}</section><button className="outline" onClick={envoyer} style={{ marginTop: 12 }}>{t('Envoyer le relevé par courriel', 'Email the statement')}</button></>}</>;
}

// Module Trésorerie (restructuration Lite, 3 déc. 2026) : AUCUN
// encaissement ni décaissement direct ici — les mouvements sont générés par
// les actions Client / Fournisseur et seulement consultés ici. L'écriture
// au grand livre reste une saisie manuelle équilibrée (fonctionnalité
// validée). Le rapprochement bancaire est une fonctionnalité, pas un module.
function TresorerieModule({ initialTab, data, settings, t, write, reload, notify }) {
  const [tab, setTab] = useState(initialTab || 'comptes');
  const tabs = [
    ['comptes', t('Comptes', 'Accounts'), '▣', null],
    ['mouvements', t('Mouvements', 'Movements'), '⇄', null],
    ['grand-livre', t('Grand livre', 'General ledger'), '▤', null],
    ['rapprochement', t('Rapprochement bancaire', 'Bank reconciliation'), '✓', null],
    ['etats-financiers', t('États financiers', 'Financial statements'), '▦', null]
  ];
  return <><PageHead eyebrow={t('Banque & caisse', 'Bank & cash')} title={(tabs.find(([id]) => id === tab) || tabs[0])[1]} /><Tabs tabs={tabs} active={tab} onChange={setTab} />
    {tab === 'comptes' && <ComptesTresorerie settings={settings} t={t} notify={notify} />}
    {tab === 'mouvements' && <MouvementsTresorerie settings={settings} t={t} />}
    {tab === 'grand-livre' && <GrandLivre settings={settings} t={t} notify={notify} />}
    {tab === 'rapprochement' && <BankReconciliationPage settings={settings} t={t} onChanged={reload} />}
    {tab === 'etats-financiers' && <FinancialStatements settings={settings} t={t} />}
  </>;
}

function ComptesTresorerie({ settings, t, notify }) {
  const [comptes, setComptes] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ nomCompte: '', numeroCompte: '', banque: '', soldeInitial: '', type: 'banque' });
  const load = useCallback(async () => {
    try {
      const r = await api.get('/tresorerie/comptes');
      setComptes(Array.isArray(r) ? r : (r.data || []));
      setLoadError('');
    } catch (e) { setLoadError(e?.message || 'Impossible de charger les comptes.'); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const submit = async (e) => {
    e.preventDefault();
    try {
      await api.post('/tresorerie/comptes/create', { ...form, soldeInitial: Number(form.soldeInitial) || 0 });
      notify(t('Compte créé', 'Account created'));
      setOpen(false); setForm({ nomCompte: '', numeroCompte: '', banque: '', soldeInitial: '', type: 'banque' }); load();
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  const supprimer = async (id) => {
    if (!window.confirm(t('Supprimer ce compte ?', 'Delete this account?'))) return;
    try { await api.delete(`/tresorerie/comptes/${id}`); notify(t('Compte supprimé', 'Account deleted')); load(); } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  return <><div className="search-row"><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouveau compte', 'New account')}</button></div>{loadError && <div className="lite-error" role="alert"><span>{loadError}</span> <button className="text-button" type="button" onClick={() => { setLoadError(''); load(); }}>{t('Réessayer', 'Retry')}</button></div>}<p className="list-total"><span>{comptes.length} {t('compte(s)', 'account(s)')}</span><span>{t('Solde total', 'Total balance')} : {money(comptes.reduce((s, c) => s + Number(c.soldeActuel ?? c.soldeInitial ?? 0), 0), settings.currency)}</span></p><section className="list-card">{comptes.map(c => <div className="invoice-row" key={c.id}><div><strong>{c.nomCompte}</strong><small>{c.banque || ''}{c.numeroCompte ? ` · ${c.numeroCompte}` : ''} · {c.type === 'caisse' ? t('Caisse', 'Cash') : c.type === 'mobile_money' ? t('Mobile money', 'Mobile money') : t('Banque', 'Bank')}</small></div><div className="align-right"><b>{money(c.soldeActuel ?? c.soldeInitial ?? 0, settings.currency)}</b></div><button className="text-button" onClick={() => supprimer(c.id)}>{t('Supprimer', 'Delete')}</button></div>)}{!comptes.length && <Empty text={t('Aucun compte bancaire, de caisse ou mobile money.', 'No bank, cash or mobile money account.')} secondary={t('Créez votre premier compte pour suivre votre trésorerie.', 'Create your first account to track your treasury.')} />}</section>{open && <Modal title={t('Nouveau compte', 'New account')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={submit}><label>{t('Nom du compte', 'Account name')}<input autoFocus required value={form.nomCompte} onChange={e => setForm({ ...form, nomCompte: e.target.value })} placeholder={t('Ex. Compte principal', 'E.g. Main account')} /></label><label>{t('Type', 'Type')}<select value={form.type} onChange={e => setForm({ ...form, type: e.target.value })}><option value="banque">{t('Banque', 'Bank')}</option><option value="caisse">{t('Caisse', 'Cash')}</option><option value="mobile_money">{t('Mobile money (TMoney / Flooz)', 'Mobile money')}</option></select></label><label>{t('Banque (facultatif)', 'Bank (optional)')}<input value={form.banque} onChange={e => setForm({ ...form, banque: e.target.value })} /></label><label>{t('Numéro de compte (facultatif)', 'Account number (optional)')}<input value={form.numeroCompte} onChange={e => setForm({ ...form, numeroCompte: e.target.value })} /></label><label>{t('Solde initial', 'Opening balance')}<input type="number" step="0.01" value={form.soldeInitial} onChange={e => setForm({ ...form, soldeInitial: e.target.value })} /></label><button className="primary wide">{t('Créer le compte', 'Create account')}</button></form></Modal>}</>;
}

function MouvementsTresorerie({ settings, t }) {
  const [mouvements, setMouvements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filtre, setFiltre] = useState('tous');
  const [q, setQ] = useState('');
  useEffect(() => {
    let active = true;
    api.get('/tresorerie/mouvements').then((r) => { if (active) { setMouvements(Array.isArray(r) ? r : (r.data || [])); setLoading(false); } }).catch((e) => { if (active) { setError(e?.message || 'Impossible de charger les mouvements.'); setLoading(false); } });
    return () => { active = false; };
  }, []);
  if (loading) return <p className="muted">{t('Chargement des mouvements…', 'Loading movements…')}</p>;
  if (error) return <div className="lite-error" role="alert">{error}</div>;
  const rows = mouvements.filter(m => (filtre === 'tous' || m.type === filtre) && (!q || (m.tiersNom || '').toLowerCase().includes(q.toLowerCase()) || (m.description || '').toLowerCase().includes(q.toLowerCase())));
  const totalEntrees = mouvements.filter(m => m.type === 'encaissement').reduce((s, m) => s + Number(m.montant || 0), 0);
  const totalSorties = mouvements.filter(m => m.type === 'decaissement').reduce((s, m) => s + Number(m.montant || 0), 0);
  return <><p className="muted">{t('Lecture seule : ces mouvements sont générés par vos encaissements (Client) et vos décaissements (Fournisseur).', 'Read-only: these movements are generated by your receipts (Customer) and payments (Supplier).')}</p><div className="search-row"><input value={q} onChange={e => setQ(e.target.value)} placeholder={t('Rechercher un tiers ou un libellé', 'Search a counterparty or description')} /></div><div className="filter-chips" role="group" aria-label={t('Filtrer par type', 'Filter by type')}>{[['tous', t('Tous', 'All')], ['encaissement', t('Entrées', 'Inflows')], ['decaissement', t('Sorties', 'Outflows')]].map(([id, label]) => <button key={id} type="button" className={filtre === id ? 'chip active' : 'chip'} onClick={() => setFiltre(id)}>{label}</button>)}</div><p className="list-total"><span>{rows.length} {t('mouvement(s)', 'movement(s)')}</span><span><span className="amount-in">+ {money(totalEntrees, settings.currency)}</span> · <span className="amount-out">− {money(totalSorties, settings.currency)}</span> · {t('Net', 'Net')} : {money(totalEntrees - totalSorties, settings.currency)}</span></p><section className="list-card">{rows.slice(0, 50).map(m => <div className="invoice-row" key={m.id}><div><strong>{m.tiersNom || m.description || t('Mouvement', 'Movement')}</strong><small>{dateOf(m.dateTransaction || m.date || m.createdAt)} · {m.categorie || (m.type === 'encaissement' ? t('Entrée', 'Inflow') : t('Sortie', 'Outflow'))}</small>{m.tiersNom && m.description ? <small>{m.description}</small> : null}</div><div className="align-right"><b className={m.type === 'encaissement' ? 'amount-in' : 'amount-out'}>{m.type === 'encaissement' ? '+' : '−'} {money(m.montant, settings.currency)}</b></div></div>)}{!rows.length && <Empty text={t('Aucun mouvement de trésorerie.', 'No treasury movements.')} secondary={t('Les encaissements et décaissements apparaîtront ici.', 'Receipts and payments will appear here.')} />}</section></>;
}

// Grand livre : consultation + saisie d'une écriture équilibrée.
// Le libellé est enregistré dans `libelle`, le numéro de pièce dans
// `numeroPiece` (correction 3 déc. 2026 : avant, les deux étaient
// silencieusement ignorés par le backend).
function GrandLivre({ settings, t, notify }) {
  const [comptes, setComptes] = useState([]);
  const [totaux, setTotaux] = useState(null);
  const [journaux, setJournaux] = useState([]);
  const [plan, setPlan] = useState([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ journalId: '', dateEcriture: today(), reference: '', description: '' });
  const [lignes, setLignes] = useState([{ compteComptableId: '', libelle: '', debit: '', credit: '' }, { compteComptableId: '', libelle: '', debit: '', credit: '' }]);
  const load = useCallback(async () => {
    const r = await api.get('/comptabilite/grand-livre');
    setComptes(r.comptes || []);
    setTotaux(r.totaux || null);
  }, []);
  useEffect(() => {
    load();
    api.get('/comptabilite/journaux').then((r) => setJournaux(Array.isArray(r) ? r : (r.data || []))).catch(() => {});
    api.get('/comptabilite/comptes').then((r) => setPlan(Array.isArray(r) ? r : (r.data || []))).catch(() => {});
  }, [load]);
  const totalDebit = lignes.reduce((s, l) => s + Number(l.debit || 0), 0);
  const totalCredit = lignes.reduce((s, l) => s + Number(l.credit || 0), 0);
  const equilibre = Math.abs(totalDebit - totalCredit) < 0.01 && totalDebit > 0;
  const updateLigne = (index, changes) => setLignes(current => current.map((l, i) => i === index ? { ...l, ...changes } : l));
  const submit = async (e) => {
    e.preventDefault();
    if (!equilibre || !form.journalId) return;
    try {
      await api.post('/comptabilite/ecritures', { journalId: Number(form.journalId), dateEcriture: form.dateEcriture, reference: form.reference || undefined, description: form.description || undefined, lignes: lignes.filter(l => l.compteComptableId).map(l => ({ compteComptableId: Number(l.compteComptableId), libelle: l.libelle || form.description || '', debit: Number(l.debit || 0), credit: Number(l.credit || 0) })) });
      notify(t('Écriture enregistrée', 'Entry recorded'));
      setOpen(false); setLignes([{ compteComptableId: '', libelle: '', debit: '', credit: '' }, { compteComptableId: '', libelle: '', debit: '', credit: '' }]); load();
    } catch (err) { notify(err.message || t('Erreur', 'Error')); }
  };
  return <><div className="search-row"><button className="primary" onClick={() => setOpen(true)}>+ {t('Nouvelle écriture', 'New entry')}</button></div>{totaux && <section className="metric-grid"><Metric label={t('Total débits', 'Total debits')} value={money(totaux.totalDebit, settings.currency)} tone="coral" /><Metric label={t('Total crédits', 'Total credits')} value={money(totaux.totalCredit, settings.currency)} tone="mint" /></section>}<section className="list-card" style={{ marginTop: 16 }}>{comptes.map(c => <div className="invoice-row" key={c.compteId}><div><strong>{c.numero} — {c.nom}</strong><small>{c.lignes.length} {t('ligne(s)', 'line(s)')}</small></div><div className="align-right"><b>{money(c.solde, settings.currency)}</b><small>{t('Débit', 'Debit')} {money(c.totalDebit, settings.currency)} · {t('Crédit', 'Credit')} {money(c.totalCredit, settings.currency)}</small></div></div>)}{!comptes.length && <Empty text={t('Aucune écriture validée au grand livre.', 'No validated entries in the general ledger.')} />}</section>{open && <Modal title={t('Nouvelle écriture au grand livre', 'New general ledger entry')} onClose={() => setOpen(false)}><form className="lite-form" onSubmit={submit}><label>{t('Journal', 'Journal')}<select required value={form.journalId} onChange={e => setForm({ ...form, journalId: e.target.value })}><option value="">{t('Choisir un journal', 'Choose a journal')}</option>{journaux.map(j => <option key={j.id} value={j.id}>{j.code} — {j.nom}</option>)}</select></label><label>{t('Date', 'Date')}<input type="date" required value={form.dateEcriture} onChange={e => setForm({ ...form, dateEcriture: e.target.value })} /></label><label>{t('Numéro de pièce (facultatif)', 'Document no. (optional)')}<input value={form.reference} onChange={e => setForm({ ...form, reference: e.target.value })} /></label><label>{t('Libellé', 'Description')}<input required value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} /></label><div className="sale-items"><div className="sale-items-head"><strong>{t('Lignes', 'Lines')}</strong><span>{lignes.length}</span></div>{lignes.map((l, index) => <fieldset className="sale-item" key={index}><label>{t('Compte', 'Account')}<select required value={l.compteComptableId} onChange={e => updateLigne(index, { compteComptableId: e.target.value })}><option value="">{t('Choisir un compte', 'Choose an account')}</option>{plan.map(c => <option key={c.id} value={c.id}>{c.numero} — {c.nom}</option>)}</select></label><label>{t('Libellé de la ligne (facultatif)', 'Line description (optional)')}<input value={l.libelle} onChange={e => updateLigne(index, { libelle: e.target.value })} /></label><div className="item-numbers"><label>{t('Débit', 'Debit')}<input type="number" min="0" step="0.01" value={l.debit} onChange={e => updateLigne(index, { debit: e.target.value })} /></label><label>{t('Crédit', 'Credit')}<input type="number" min="0" step="0.01" value={l.credit} onChange={e => updateLigne(index, { credit: e.target.value })} /></label></div></fieldset>)}<button type="button" className="outline add-item" onClick={() => setLignes(current => [...current, { compteComptableId: '', libelle: '', debit: '', credit: '' }])}>+ {t('Ajouter une ligne', 'Add line')}</button></div><div className="form-total"><span>{t('Débit', 'Debit')} {money(totalDebit, settings.currency)} · {t('Crédit', 'Credit')} {money(totalCredit, settings.currency)}</span><b>{equilibre ? t('Équilibrée', 'Balanced') : t('Non équilibrée', 'Not balanced')}</b></div><button className="primary wide" type="submit" disabled={!equilibre}>{t('Enregistrer l’écriture', 'Save entry')}</button></form></Modal>}</>;
}

// Réglages — contenus validés par Cap le 30 nov. 2026 (restructuration
// Lite, 3 déc. 2026) : Informations de l'entreprise (+ TVA), Comptes
// comptables configurables + comportements de trésorerie (11 déc.
// 2026), Langue,
// Devise affichée, Utilisateurs, Abonnement, Sécurité (changement de mot
// de passe + sessions), Installer l'application, Se déconnecter. Les infos
// d'inscription sont modifiables ici. Le changement d'adresse e-mail reste
// hors périmètre (nécessite une re-vérification de la nouvelle adresse).
function Settings({ settings, saveSettings, t, logout, installPrompt, user }) {
  const [entreprise, setEntreprise] = useState(null);
  const [entError, setEntError] = useState('');
  const [entForm, setEntForm] = useState(null);
  const [tvaMode, setTvaMode] = useState('18');
  const [tvaPerso, setTvaPerso] = useState('');
  const [profil, setProfil] = useState({ nom: user?.nom || '', prenom: user?.prenom || '' });
  const [utilisateurs, setUtilisateurs] = useState([]);
  const [limites, setLimites] = useState(null);
  const [abonnement, setAbonnement] = useState(null);
  const [plans, setPlans] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [message, setMessage] = useState('');
  const [showUserForm, setShowUserForm] = useState(false);
  const [newUser, setNewUser] = useState({ username: '', email: '', password: '', nom: '', prenom: '', role: 'utilisateur' });
  const [mdp, setMdp] = useState({ actuel: '', nouveau: '', confirmation: '' });
  // Comptes comptables configurables (règle Cap, 11 déc. 2026) :
  // l'utilisateur définit ses codes, aucun code n'est bloqué.
  const [compta, setCompta] = useState(null);
  const [comptaError, setComptaError] = useState('');
  const [planComptes, setPlanComptes] = useState([]);
  const install = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
  };
  useEffect(() => {
    api.get('/parametres/entreprise').then((r) => setEntreprise(r.data || r)).catch(() => setEntError(t('Impossible de charger les informations de l’entreprise.', 'Could not load the company information.')));
    api.get('/entreprise/utilisateurs').then((r) => { setUtilisateurs(r.utilisateurs || []); setLimites(r.limites || null); }).catch(() => {});
    api.get('/auth-security/sessions').then((r) => setSessions(Array.isArray(r) ? r : (r.data || []))).catch(() => {});
    api.get('/abonnements/plans').then((r) => setPlans(Array.isArray(r) ? r : (r.data || []))).catch(() => {});
    api.get('/parametres/comptabilite').then((r) => setCompta(r.data || r)).catch(() => setComptaError(t('Impossible de charger les comptes comptables configurables.', 'Could not load the configurable accounting accounts.')));
    api.get('/comptabilite/comptes').then((r) => setPlanComptes(Array.isArray(r) ? r : (r.data || []))).catch(() => {});
  }, []);
  useEffect(() => {
    if (entreprise) {
      setEntForm({ nom: entreprise.nom || '', raisonSociale: entreprise.raisonSociale || '', adresse: entreprise.adresse || '', ville: entreprise.ville || '', pays: entreprise.pays || '', telephone: entreprise.telephone || '', email: entreprise.email || '', devise: normalizeCurrency(entreprise.devise), systemeComptable: entreprise.systemeComptable || 'SYSCOHADA' });
      const taux = Number(entreprise.tauxTva);
      if (taux === 0) setTvaMode('0');
      else if (taux === 18) setTvaMode('18');
      else { setTvaMode('personnalise'); setTvaPerso(String(taux || '')); }
    }
  }, [entreprise]);
  useEffect(() => {
    if (!user?.entrepriseId) return;
    api.get(`/abonnements/${user.entrepriseId}`).then((r) => setAbonnement(r.data || r)).catch(() => {});
  }, [user?.entrepriseId]);
  const saveEntreprise = async (e) => {
    e.preventDefault();
    const tauxTva = tvaMode === 'personnalise' ? Number(tvaPerso) : Number(tvaMode);
    try {
      const r = await api.put('/parametres/entreprise', { ...entForm, tauxTva });
      setEntreprise(r.data || r); setMessage(t('Informations de l’entreprise enregistrées.', 'Company information saved.'));
    } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  const saveCompta = async (e) => {
    e.preventDefault();
    try {
      const r = await api.put('/parametres/comptabilite', {
        comptes: compta.comptes,
        exigerCompteBancaire: compta.exigerCompteBancaire,
        bloquerDecouvertBancaire: compta.bloquerDecouvertBancaire,
      });
      setCompta(r.data || r);
      setMessage(t('Comptes comptables enregistrés. Les prochaines écritures automatiques utiliseront vos codes.', 'Accounting accounts saved. Future automatic entries will use your codes.'));
    } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  const saveProfil = async (e) => {
    e.preventDefault();
    try {
      await api.put('/parametres/profil', { nom: profil.nom, prenom: profil.prenom });
      setMessage(t('Profil mis à jour.', 'Profile updated.'));
    } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  const createUser = async (e) => {
    e.preventDefault();
    try {
      await api.post('/entreprise/utilisateurs', newUser);
      setMessage(t('Utilisateur créé.', 'User created.'));
      setShowUserForm(false); setNewUser({ username: '', email: '', password: '', nom: '', prenom: '', role: 'utilisateur' });
      const r = await api.get('/entreprise/utilisateurs'); setUtilisateurs(r.utilisateurs || []);
    } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  const changePassword = async (e) => {
    e.preventDefault();
    if (mdp.nouveau !== mdp.confirmation) { setMessage(t('La confirmation ne correspond pas au nouveau mot de passe.', 'Confirmation does not match the new password.')); return; }
    try {
      await api.post('/auth-security/change-password', { motDePasseActuel: mdp.actuel, nouveauMotDePasse: mdp.nouveau });
      setMessage(t('Mot de passe modifié.', 'Password changed.'));
      setMdp({ actuel: '', nouveau: '', confirmation: '' });
    } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  const closeSession = async (id) => {
    try { await api.delete(`/auth-security/sessions/${id}`); setSessions(sessions.filter(s => s.id !== id)); setMessage(t('Session fermée.', 'Session closed.')); } catch (err) { setMessage(err.message || t('Erreur', 'Error')); }
  };
  // Sessions affichées sans données techniques : on masque les sessions
  // système du reset nocturne (userAgent « reset-fixed-demo ») et on ne
  // montre ni adresse IP ni agent utilisateur.
  const sessionsVisibles = sessions.filter(s => s.userAgent !== 'reset-fixed-demo' && s.ipAddress !== 'reset');
  return <>
    <PageHead eyebrow={t('Votre espace', 'Your space')} title={t('Réglages', 'Settings')} />
    {message && <div className="toast">{message}</div>}
    <section className="settings-card">
      <h2 className="subheading">{t('Mon profil', 'My profile')}</h2>
      <form className="lite-form" onSubmit={saveProfil}>
        <label>{t('Prénom', 'First name')}<input value={profil.prenom} onChange={e => setProfil({ ...profil, prenom: e.target.value })} /></label>
        <label>{t('Nom', 'Last name')}<input value={profil.nom} onChange={e => setProfil({ ...profil, nom: e.target.value })} /></label>
        <p className="install-help">{t('Votre adresse e-mail ne peut pas être modifiée ici : un changement d’e-mail exige une re-vérification.', 'Your email address cannot be changed here: changing it requires re-verification.')}</p>
        <button className="primary wide">{t('Enregistrer mon profil', 'Save my profile')}</button>
      </form>
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Informations de l’entreprise', 'Company information')}</h2>
      {entForm ? <form className="lite-form" onSubmit={saveEntreprise}>
        <label>{t('Nom de l’entreprise', 'Company name')}<input required value={entForm.nom} onChange={e => setEntForm({ ...entForm, nom: e.target.value })} /></label>
        <label>{t('Raison sociale (facultatif)', 'Legal name (optional)')}<input value={entForm.raisonSociale} onChange={e => setEntForm({ ...entForm, raisonSociale: e.target.value })} /></label>
        <label>{t('Adresse', 'Address')}<input value={entForm.adresse} onChange={e => setEntForm({ ...entForm, adresse: e.target.value })} /></label>
        <label>{t('Ville', 'City')}<input value={entForm.ville} onChange={e => setEntForm({ ...entForm, ville: e.target.value })} /></label>
        <label>{t('Pays', 'Country')}<input value={entForm.pays} onChange={e => setEntForm({ ...entForm, pays: e.target.value })} /></label>
        <label>{t('Téléphone', 'Phone')}<input value={entForm.telephone} onChange={e => setEntForm({ ...entForm, telephone: e.target.value })} /></label>
        <label>{t('Courriel', 'Email')}<input type="email" value={entForm.email} onChange={e => setEntForm({ ...entForm, email: e.target.value })} /></label>
        <label>{t('Devise', 'Currency')}<select value={entForm.devise} onChange={e => setEntForm({ ...entForm, devise: e.target.value })}><option>XOF</option></select></label>
        <label>{t('Taux de TVA', 'VAT rate')}<select value={tvaMode} onChange={e => setTvaMode(e.target.value)}><option value="0">0 %</option><option value="18">18 %</option><option value="personnalise">{t('Personnalisé', 'Custom')}</option></select></label>
        {tvaMode === 'personnalise' && <label>{t('Taux personnalisé (%)', 'Custom rate (%)')}<input type="number" min="0" max="100" step="0.01" required value={tvaPerso} onChange={e => setTvaPerso(e.target.value)} /></label>}
        <label>{t('Système comptable', 'Accounting system')}<select value={entForm.systemeComptable} onChange={e => setEntForm({ ...entForm, systemeComptable: e.target.value })}><option value="SYSCOHADA">SYSCOHADA</option><option value="IFRS">IFRS</option><option value="PCG">PCG</option></select></label>
        <button className="primary wide">{t('Enregistrer l’entreprise', 'Save company')}</button>
      </form> : entError ? <div className="lite-error" role="alert"><span>{entError}</span> <button className="text-button" type="button" onClick={() => { setEntError(''); api.get('/parametres/entreprise').then((r) => setEntreprise(r.data || r)).catch(() => setEntError(t('Impossible de charger les informations de l’entreprise.', 'Could not load the company information.'))); }}>{t('Réessayer', 'Retry')}</button></div> : <p className="muted">{t('Chargement…', 'Loading…')}</p>}
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Comptes comptables', 'Accounting accounts')}</h2>
      <p className="install-help">{t('Vous définissez vos codes : le logiciel ne bloque aucun numéro de compte. Ces comptes servent aux écritures automatiques (ventes, encaissements, achats, dépenses, TVA, clôture). Les valeurs affichées sont vos choix ou, à défaut, les comptes SYSCOHADA habituels. Choisissez un compte de votre plan ou saisissez votre propre code.', 'You define your codes: the software blocks no account number. These accounts are used by automatic entries (sales, receipts, purchases, expenses, VAT, closing). Values shown are your choices or, by default, the usual SYSCOHADA accounts. Pick an account from your chart or type your own code.')}</p>
      {compta ? <form className="lite-form" onSubmit={saveCompta}>
        <datalist id="lite-plan-comptes">{planComptes.map(c => <option key={c.id} value={c.numero} label={c.nom} />)}</datalist>
        {[...new Set(compta.definitions.map(d => d.group))].map(group => <fieldset key={group} className="sale-item">
          <legend><strong>{group}</strong></legend>
          {compta.definitions.filter(d => d.group === group).map(d => <label key={d.key}>{d.label}
            <input list="lite-plan-comptes" value={compta.comptes[d.key] || ''} onChange={e => setCompta({ ...compta, comptes: { ...compta.comptes, [d.key]: e.target.value } })} />
            {compta.comptes[d.key] !== d.defaultCode && <small>{t('Défaut SYSCOHADA', 'SYSCOHADA default')} : {d.defaultCode}</small>}
          </label>)}
        </fieldset>)}
        <label>
          <input type="checkbox" checked={Boolean(compta.exigerCompteBancaire)} onChange={e => setCompta({ ...compta, exigerCompteBancaire: e.target.checked })} />
          {' '}{t('Exiger un compte bancaire pour virement, mobile money et carte', 'Require a bank account for transfers, mobile money and card')}
          <small>{t('Par défaut, un paiement sans compte désigné est enregistré avec un avertissement, sans mouvement de trésorerie. Activé, il est refusé tant qu’aucun compte n’est désigné.', 'By default, a payment with no designated account is saved with a warning and no treasury movement. When on, it is refused until an account is designated.')}</small>
        </label>
        <label>
          <input type="checkbox" checked={Boolean(compta.bloquerDecouvertBancaire)} onChange={e => setCompta({ ...compta, bloquerDecouvertBancaire: e.target.checked })} />
          {' '}{t('Bloquer le découvert sur les comptes bancaires', 'Block overdrafts on bank accounts')}
          <small>{t('Par défaut, un compte bancaire peut devenir négatif. Activé, un décaissement supérieur au solde du compte désigné est refusé. La caisse, elle, ne devient jamais négative.', 'By default, a bank account may go negative. When on, a disbursement above the designated account balance is refused. Cash never goes negative either way.')}</small>
        </label>
        <button className="primary wide">{t('Enregistrer les comptes comptables', 'Save accounting accounts')}</button>
      </form> : comptaError ? <div className="lite-error" role="alert"><span>{comptaError}</span></div> : <p className="muted">{t('Chargement…', 'Loading…')}</p>}
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Préférences d’affichage', 'Display preferences')}</h2>
      <label>{t('Langue', 'Language')}
        <select value={settings.language} onChange={e => saveSettings({ ...settings, language: e.target.value })}>
          <option value="fr">Français</option>
          <option value="en">English</option>
        </select>
      </label>
      <label>{t('Devise affichée', 'Displayed currency')}
        <select value={settings.currency} onChange={e => saveSettings({ ...settings, currency: e.target.value })}>
          <option>XOF</option>
        </select>
      </label>
      <p className="install-help">{t('Lite fonctionne en XOF partout : aucune autre devise n’est proposée et aucune conversion monétaire n’est effectuée.', 'Lite works in XOF everywhere: no other currency is offered and no currency conversion is performed.')}</p>
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Utilisateurs', 'Users')}</h2>
      {limites && <p className="muted">{limites.utilisateursActuels}{limites.illimite ? '' : ` / ${limites.limiteUtilisateurs}`} {t('utilisateurs', 'users')} · {t('Forfait', 'Plan')} : {limites.planNom || (user?.isDemo ? t('Démonstration', 'Demonstration') : t('Essai gratuit', 'Free trial'))}</p>}
      <section className="list-card">{utilisateurs.map(u => <div className="debt-row" key={u.id}><div className="avatar small">{(u.prenom || u.nom || u.username || '?').slice(0, 1)}</div><div className="grow"><strong>{u.prenom || ''} {u.nom || ''}</strong><small>{u.email} · {u.role || ''}</small></div></div>)}{!utilisateurs.length && <Empty text={t('Aucun utilisateur chargé.', 'No users loaded.')} />}</section>
      <button className="outline" style={{ marginTop: 12 }} onClick={() => setShowUserForm(!showUserForm)}>+ {t('Ajouter un utilisateur', 'Add user')}</button>
      {showUserForm && <form className="lite-form" onSubmit={createUser} style={{ marginTop: 12 }}>
        <label>{t('Nom d’utilisateur', 'Username')}<input required value={newUser.username} onChange={e => setNewUser({ ...newUser, username: e.target.value })} /></label>
        <label>{t('Courriel', 'Email')}<input type="email" required value={newUser.email} onChange={e => setNewUser({ ...newUser, email: e.target.value })} /></label>
        <label>{t('Mot de passe', 'Password')}<input type="password" required minLength={8} value={newUser.password} onChange={e => setNewUser({ ...newUser, password: e.target.value })} /></label>
        <label>{t('Prénom', 'First name')}<input value={newUser.prenom} onChange={e => setNewUser({ ...newUser, prenom: e.target.value })} /></label>
        <label>{t('Nom', 'Last name')}<input value={newUser.nom} onChange={e => setNewUser({ ...newUser, nom: e.target.value })} /></label>
        <label>{t('Rôle', 'Role')}<select value={newUser.role} onChange={e => setNewUser({ ...newUser, role: e.target.value })}><option value="utilisateur">{t('Utilisateur', 'User')}</option><option value="admin">{t('Administrateur', 'Administrator')}</option><option value="comptable">{t('Comptable', 'Accountant')}</option></select></label>
        <button className="primary wide">{t('Créer l’utilisateur', 'Create user')}</button>
      </form>}
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Abonnement', 'Subscription')}</h2>
      {abonnement ? <p className="muted">{t('Forfait actuel', 'Current plan')} : <strong>{abonnement.planNom || abonnement.planId || abonnement.plan || '—'}</strong> · {t('Statut', 'Status')} : {abonnement.statut || '—'}</p> : <p className="muted">{t('Aucun abonnement actif.', 'No active subscription.')}</p>}
      {plans.length > 0 && <section className="list-card">{plans.map(p => <div className="debt-row" key={p.id}><div className="grow"><strong>{p.nom}</strong><small>{money(p.prixMensuel ?? p.prix ?? 0, settings.currency)} / {t('mois', 'month')}</small></div></div>)}</section>}
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Sécurité', 'Security')}</h2>
      <form className="lite-form" onSubmit={changePassword}>
        <label>{t('Mot de passe actuel', 'Current password')}<input type="password" required value={mdp.actuel} onChange={e => setMdp({ ...mdp, actuel: e.target.value })} /></label>
        <label>{t('Nouveau mot de passe (8 caractères minimum)', 'New password (8 characters minimum)')}<input type="password" required minLength={8} value={mdp.nouveau} onChange={e => setMdp({ ...mdp, nouveau: e.target.value })} /></label>
        <label>{t('Confirmer le nouveau mot de passe', 'Confirm new password')}<input type="password" required value={mdp.confirmation} onChange={e => setMdp({ ...mdp, confirmation: e.target.value })} /></label>
        <button className="primary wide">{t('Changer le mot de passe', 'Change password')}</button>
      </form>
      <h3 className="subheading" style={{ marginTop: 16 }}>{t('Sessions actives', 'Active sessions')}</h3>
      <section className="list-card">{sessionsVisibles.map(s => <div className="debt-row" key={s.id}><div className="grow"><strong>{String(s.id) === String(localStorage.getItem('sessionId')) ? t('Cette session', 'This session') : t('Autre session', 'Other session')}</strong><small>{t('Ouverte le', 'Opened on')} {dateOf(s.createdAt)}</small></div><button className="text-button" onClick={() => closeSession(s.id)}>{t('Fermer', 'Close')}</button></div>)}{!sessionsVisibles.length && <Empty text={t('Aucune session active listée.', 'No active sessions listed.')} />}</section>
    </section>
    <section className="settings-card">
      <h2 className="subheading">{t('Application', 'App')}</h2>
      {installPrompt ? (
        <button className="primary wide" onClick={install}>{t('Installer l’application', 'Install the app')}</button>
      ) : (
        <p className="install-help">{window.matchMedia?.('(display-mode: standalone)').matches ? t('Application installée. Vous pouvez travailler plus vite depuis votre écran d’accueil.', 'App installed. You can work faster from your home screen.') : t('Pour installer : ouvrez le menu du navigateur puis “Ajouter à l’écran d’accueil”. Sur iPhone : Partager, puis “Sur l’écran d’accueil”.', 'To install: open your browser menu and choose “Add to Home screen”. On iPhone: Share, then “Add to Home Screen”.')}</p>
      )}
    </section>
    <section className="settings-links">
      <a href="/">← {t('Retour à l’accueil', 'Back to home')}</a>
      <button className="danger-link" onClick={logout}>{t('Se déconnecter', 'Log out')}</button>
    </section>
  </>;
}

function LiteReports({ data, settings, t }) {
  const [receipt, setReceipt] = useState(null);
  const [exportError, setExportError] = useState('');
  const exportCsv = async (endpoint, filename) => { setExportError(''); try { await api.download(endpoint, filename); } catch (e) { setExportError(e?.message || t('Export impossible.', 'Export failed.')); } };
  const sales = data.invoices.filter(i => dateOf(i.dateFacture) === today());
  const total = Number(data.daySummary?.ventes ?? sales.reduce((s, x) => s + Number(x.totalTTC || 0), 0));
  const expenses = data.expenses.filter(x => dateOf(x.dateDepense) === today());
  const expenseTotal = expenses.reduce((s, x) => s + Number(x.montant || 0), 0);
  const received = Number(data.daySummary?.encaissements ?? sales.reduce((s, x) => s + Number(x.montantPaye || 0), 0));
  const printHtml = (item) => `<html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;padding:24px;max-width:720px;margin:auto;color:#172326}h1{font-size:24px}.receipt-line{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px;padding:10px 0;border-bottom:1px solid #ddd;break-inside:avoid}.receipt-line span{overflow-wrap:anywhere}.receipt-total{text-align:right;margin-top:24px}@media print{body{padding:0}}</style></head><body><h1>ComptaOrion Lite</h1><h2>${escapeHtml(item ? `Reçu ${item.numeroFacture || '#' + item.id}` : `Rapport du ${today()}`)}</h2><p>${escapeHtml(item ? (item.client?.nom || 'Client comptant') : `${sales.length} vente(s)`)}</p>${item ? `${item.items?.map(x => `<div class="receipt-line"><span>${escapeHtml(x.description)}<br><small>${escapeHtml(x.quantite)} × ${escapeHtml(money(x.prixUnitaire, settings.currency))}</small></span><b>${escapeHtml(money(Number(x.quantite) * Number(x.prixUnitaire), settings.currency))}</b></div>`).join('') || ''}<h2 class="receipt-total">${escapeHtml(money(item.totalTTC, settings.currency))}</h2>` : `<p>Ventes: ${escapeHtml(money(total, settings.currency))}</p><p>Dépenses: ${escapeHtml(money(expenseTotal, settings.currency))}</p><p>Encaissements: ${escapeHtml(money(received, settings.currency))}</p><h2>Solde de caisse: ${escapeHtml(money(received - expenseTotal, settings.currency))}</h2>`}</body></html>`;
  const openDetail = async (item) => { if (item.items) return setReceipt(item); try { const result = await api.get(`/factures/${item.id}`); setReceipt(result?.data || result); } catch { setReceipt(item); } };
  const print = (item) => { const w = window.open('', '_blank'); w.document.write(printHtml(item)); w.document.close(); w.print(); };
  const pngBlob = (item) => new Promise(resolve => { const lines = item.items || []; const canvas = document.createElement('canvas'); canvas.width = 900; const c = canvas.getContext('2d'); c.font = '22px system-ui'; const wrap = (text, maxWidth) => { const output = []; let current = ''; for (const word of String(text || '').split(/\s+/)) { if (!word) continue; const parts = c.measureText(word).width <= maxWidth ? [word] : word.match(/.{1,24}/g); for (const part of parts) { const candidate = current ? `${current} ${part}` : part; if (c.measureText(candidate).width > maxWidth && current) { output.push(current); current = part; } else current = candidate; } } if (current) output.push(current); return output.length ? output : ['']; }; const rows = lines.map(line => ({ line, descriptionLines: wrap(line.description, 620) })); const rowsHeight = rows.reduce((sum, row) => sum + row.descriptionLines.length * 28 + 54, 0); canvas.height = Math.max(600, 390 + rowsHeight); c.fillStyle = '#f8f2e8'; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = '#172326'; c.font = 'bold 42px system-ui'; c.fillText('ComptaOrion Lite', 60, 90); c.font = '22px system-ui'; c.fillText(`Reçu ${item.numeroFacture || '#' + item.id}`, 60, 150); c.fillText(item.client?.nom || t('Client comptant', 'Cash customer'), 60, 210); let y = 280; rows.forEach(({ line, descriptionLines }) => { c.font = '22px system-ui'; descriptionLines.forEach(chunk => { c.fillText(chunk, 60, y); y += 28; }); c.font = '18px system-ui'; c.fillStyle = '#56615f'; c.fillText(`${line.quantite} × ${money(line.prixUnitaire, settings.currency)}`, 60, y); c.textAlign = 'right'; c.fillText(money(Number(line.quantite) * Number(line.prixUnitaire), settings.currency), 840, y); c.textAlign = 'left'; c.fillStyle = '#172326'; y += 54; }); c.font = 'bold 38px system-ui'; c.textAlign = 'right'; c.fillText(money(item.totalTTC, settings.currency), 840, canvas.height - 70); canvas.toBlob(resolve, 'image/png'); });
  const shareReport = async () => { const text = `Rapport ComptaOrion Lite du ${today()} — ventes ${money(total, settings.currency)}, dépenses ${money(expenseTotal, settings.currency)}, encaissements ${money(received, settings.currency)}, solde de caisse ${money(received - expenseTotal, settings.currency)}`; if (navigator.share) await navigator.share({ title: 'Rapport ComptaOrion Lite', text }); else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank'); };
  const shareReceipt = async () => { const blob = await pngBlob(receipt); if (!blob) return; const file = new File([blob], 'recu-comptaorion.png', { type: 'image/png' }); if (navigator.share && navigator.canShare?.({ files: [file] })) await navigator.share({ title: 'Reçu ComptaOrion Lite', files: [file] }); else { const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } };
  const downloadExcel = async () => {
    const day = today();
    const mod = await import('xlsx');
    const XLSX = mod.default && mod.default.utils ? mod.default : mod;
    const rows = [
      ['ComptaOrion Lite — Rapport du jour'],
      ['Date', day],
      [],
      [`Ventes du jour (${settings.currency})`, total],
      ['Nombre de ventes', sales.length],
      [`Encaissements (${settings.currency})`, received],
      [],
      ['N°', 'Client', `Total TTC (${settings.currency})`],
      ...sales.map((invoice) => [invoice.numeroFacture || `#${invoice.id}`, invoice.client?.nom || t('Client comptant', 'Cash customer'), Number(invoice.totalTTC || 0)]),
    ];
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet['!cols'] = [{ wch: 28 }, { wch: 32 }, { wch: 20 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Rapport du jour');
    XLSX.writeFile(workbook, `Rapport_Jour_${day}.xlsx`);
  };
  const downloadPdf = async () => {
    const day = today();
    const { jsPDF } = await import('jspdf');
    const autoTable = (await import('jspdf-autotable')).default;
    const clean = (value) => String(value).replace(/ /g, ' ');
    const doc = new jsPDF();
    doc.setFontSize(16);
    doc.text('ComptaOrion Lite — Rapport du jour', 14, 18);
    doc.setFontSize(11);
    doc.text(`Date : ${day}`, 14, 28);
    doc.text(clean(`Ventes du jour : ${money(total, settings.currency)}`), 14, 36);
    doc.text(`Nombre de ventes : ${sales.length}`, 14, 44);
    doc.text(clean(`Encaissements : ${money(received, settings.currency)}`), 14, 52);
    autoTable(doc, {
      startY: 60,
      head: [['N°', 'Client', 'Total TTC']],
      body: sales.map((invoice) => [invoice.numeroFacture || `#${invoice.id}`, invoice.client?.nom || t('Client comptant', 'Cash customer'), clean(money(invoice.totalTTC, settings.currency))]),
    });
    doc.save(`Rapport_Jour_${day}.pdf`);
  };
  return <><section className="report-hero"><span>{t('Rapport du jour', 'Today’s report')}</span><strong>{money(total, settings.currency)}</strong><small>{sales.length} {t('vente(s)', 'sale(s)')}</small><div><button className="primary" onClick={() => print()}>{t('Imprimer / PDF', 'Print / PDF')}</button><button className="outline light" onClick={shareReport}>{t('Partager', 'Share')}</button><button className="outline light" onClick={downloadExcel}>{t('Télécharger Excel', 'Download Excel')}</button><button className="outline light" onClick={downloadPdf}>{t('Télécharger PDF', 'Download PDF')}</button></div></section><h2 className="subheading">{t('Exports CSV', 'CSV exports')}</h2><section className="list-card"><div className="form-split"><button className="outline" onClick={() => exportCsv('/clients/export/csv', 'clients.csv')}>{t('Clients (CSV)', 'Customers (CSV)')}</button><button className="outline" onClick={() => exportCsv('/factures/export/csv', 'factures.csv')}>{t('Factures (CSV)', 'Invoices (CSV)')}</button><button className="outline" onClick={() => exportCsv('/depenses/export?format=csv', 'depenses.csv')}>{t('Dépenses (CSV)', 'Expenses (CSV)')}</button><button className="outline" onClick={() => exportCsv('/comptabilite/export/ecritures', 'ecritures.csv')}>{t('Écritures comptables (CSV)', 'Accounting entries (CSV)')}</button></div>{exportError && <p className="install-help" role="alert">{exportError}</p>}</section><h2 className="subheading">{t('Derniers reçus', 'Recent receipts')}</h2><section className="list-card">{data.invoices.slice(0, 8).map(i => <div className="invoice-row" key={i.id}><div><strong>{i.client?.nom || t('Client comptant', 'Cash customer')}</strong><small>{i.numeroFacture || `#${i.id}`} · {dateOf(i.dateFacture)}</small></div><button className="outline" onClick={() => openDetail(i)}>{t('Ouvrir', 'Open')}</button></div>)}</section>{receipt && <Modal title={t('Reçu', 'Receipt')} onClose={() => setReceipt(null)}><div className="receipt-preview"><span>ComptaOrion Lite</span><small>{receipt.numeroFacture || `#${receipt.id}`}</small>{receipt.items?.map(x => <p key={x.id || x.description}>{x.description} · {x.quantite} × {money(x.prixUnitaire, settings.currency)}</p>)}<h3>{money(receipt.totalTTC, settings.currency)}</h3><p>{receipt.client?.nom || t('Client comptant', 'Cash customer')}</p></div><div className="form-split"><button className="primary" onClick={shareReceipt}>{t('Partager PNG', 'Share PNG')}</button><button className="outline" onClick={() => print(receipt)}>{t('Imprimer / PDF', 'Print / PDF')}</button></div></Modal>}</>;
}
