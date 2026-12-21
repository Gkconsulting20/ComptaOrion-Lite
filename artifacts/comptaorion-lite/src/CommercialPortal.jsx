import { useCallback, useEffect, useState } from 'react';
import './commercial-portal.css';

const TOKEN_KEY = 'commercialPortalToken';
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 8)}01`;

function unwrap(value) {
  return value?.data?.data ?? value?.data ?? value;
}

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(number)} XOF` : '—';
}

function date(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value).slice(0, 10) : new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }).format(parsed);
}

async function portalRequest(path, options = {}) {
  const token = sessionStorage.getItem(TOKEN_KEY);
  const response = await fetch(`/api/commercial-portal${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  let result = {};
  try { result = await response.json(); } catch { result = {}; }
  if (!response.ok) {
    const failure = new Error(result.message || result.error || 'Une erreur est survenue. Réessayez.');
    failure.status = response.status;
    throw failure;
  }
  return unwrap(result);
}

function PortalLoading() {
  return <div className="cp-loading" data-testid="commercial-state-loading" aria-label="Chargement"><i /><i /><i /><i /></div>;
}

function PortalError({ message, retry }) {
  return <section className="cp-state" role="alert" data-testid="commercial-state-error"><span className="cp-state-mark">!</span><h2>Impossible de charger votre espace</h2><p>{message}</p><button className="cp-button cp-button-primary" data-testid="commercial-button-retry" onClick={retry}>Réessayer</button></section>;
}

function PortalEmpty({ title, detail }) {
  return <div className="cp-empty" data-testid="commercial-state-empty"><span className="cp-empty-line" /><strong>{title}</strong><p>{detail}</p></div>;
}

export default function CommercialPortal() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) || '');
  const [profile, setProfile] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [page, setPage] = useState('overview');
  const [reports, setReports] = useState(null);
  const [from, setFrom] = useState(monthStart);
  const [to, setTo] = useState(today);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loading, setLoading] = useState(Boolean(token));
  const [error, setError] = useState('');
  const [loginError, setLoginError] = useState('');
  const [notice, setNotice] = useState('');

  const loadPortal = useCallback(async () => {
    if (!sessionStorage.getItem(TOKEN_KEY)) return;
    setLoading(true);
    setError('');
    try {
      const [me, data] = await Promise.all([
        portalRequest('/me'),
        portalRequest('/dashboard'),
      ]);
      setProfile(me);
      setDashboard(data);
      setToken(sessionStorage.getItem(TOKEN_KEY) || '');
    } catch (loadFailure) {
      setError(loadFailure.message || 'Chargement indisponible.');
      if (loadFailure.status === 401) {
        sessionStorage.removeItem(TOKEN_KEY);
        setToken('');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (token) loadPortal();
  }, [token, loadPortal]);

  const loadReports = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await portalRequest(`/reports?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      setReports(result);
    } catch (loadFailure) {
      setError(loadFailure.message || 'Le rapport est momentanément indisponible.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    if (token && page === 'reports') loadReports();
  }, [token, page, loadReports]);

  const login = async (event) => {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError('');
    try {
      const result = await portalRequest('/login', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const authToken = result.token ?? result.data?.token;
      if (!result.success || !authToken) throw new Error(result.message || 'Identifiants incorrects ou session indisponible.');
      sessionStorage.setItem(TOKEN_KEY, authToken);
      setToken(authToken);
      setProfile(result.commercial ?? result.data?.commercial ?? null);
      setPassword('');
    } catch (loginFailure) {
      setLoginError(loginFailure.message || 'Connexion impossible. Vérifiez vos identifiants.');
    } finally {
      setLoginBusy(false);
    }
  };

  const logout = () => {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken('');
    setProfile(null);
    setDashboard(null);
    setReports(null);
    setPage('overview');
    setNotice('Vous êtes déconnecté.');
  };

  const displayName = [profile?.prenom, profile?.nom].filter(Boolean).join(' ') || 'Espace commercial';
  const fullSales = dashboard?.ventes || [];
  const referralLink = dashboard?.lienParrainage
    ? new URL(dashboard.lienParrainage, window.location.origin).href
    : '';

  if (!token) return <main className="cp-auth-shell" data-testid="commercial-login">
    <section className="cp-auth-aside">
      <div className="cp-brand"><span className="cp-brand-mark">O</span><strong>ComptaOrion <em>Lite</em></strong></div>
      <div className="cp-auth-copy"><span className="cp-eyebrow">Espace commercial</span><h1>Votre activité.<br /><i>En clair.</i></h1><p>Retrouvez les entreprises que vous avez accompagnées, vos ventes et votre rapport de période dans un espace qui vous est réservé.</p></div>
      <div className="cp-auth-foot"><span className="cp-live-dot" /> Portail sécurisé · accès personnel</div>
    </section>
    <section className="cp-auth-main">
      <form className="cp-login-card" onSubmit={login} data-testid="form-commercial-login">
        <span className="cp-eyebrow">Bienvenue</span><h2>Connexion commerciale</h2><p>Utilisez les identifiants communiqués par votre administrateur.</p>
        {loginError && <div className="cp-form-error" role="alert" data-testid="commercial-login-error">{loginError}</div>}
        <label className="cp-field">Adresse e-mail<input data-testid="commercial-input-email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="vous@entreprise.com" /></label>
        <label className="cp-field">Mot de passe<input data-testid="commercial-input-password" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Votre mot de passe" /></label>
        <button className="cp-button cp-button-primary cp-login-submit" data-testid="commercial-button-login" disabled={loginBusy}>{loginBusy ? 'Connexion…' : 'Accéder à mon espace'}<span aria-hidden="true">→</span></button>
        <small className="cp-login-note">Votre session commerciale est indépendante de votre compte client ComptaOrion Lite.</small>
      </form>
    </section>
  </main>;

  const stats = dashboard?.stats || {};
  const reportStats = reports?.stats || {};
  const reportSales = reports?.ventes || [];
  const reportQuery = () => {
    const rows = reportSales;
    const csv = [
      ['Date', 'Client', 'Vente (XOF)', 'Commission (XOF)', 'État de la commission', 'État de la vente'],
      ...rows.map((row) => [row.dateVente || '', row.clientNom || '', row.montantVente ?? '', row.commission ?? '', row.etatCommission || '', row.statut || '']),
    ].map((row) => row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(';')).join('\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
    link.download = `rapport-commercial-${from}-${to}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  const codeCourt = dashboard?.codeCourt || profile?.codeCourt || '';
  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(codeCourt);
      setNotice('Code commercial copié.');
    } catch {
      setNotice('Copie indisponible sur cet appareil. Sélectionnez le code pour le copier.');
    }
  };
  const openDemo = async () => {
    try {
      const response = await fetch('/api/auth/demo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json();
      if (!response.ok || !data.token) throw new Error(data.error || 'Démonstration indisponible.');
      localStorage.setItem('token', data.token);
      localStorage.setItem('refreshToken', data.refreshToken);
      localStorage.setItem('user', JSON.stringify(data.user));
      localStorage.setItem('entrepriseId', data.user.entrepriseId);
      localStorage.setItem('demo', '1');
      if (data.entreprise) localStorage.setItem('entreprise', JSON.stringify(data.entreprise));
      window.open('/', '_blank', 'noopener');
    } catch (demoFailure) {
      setNotice(demoFailure.message || 'Démonstration indisponible pour le moment.');
    }
  };
  const copyReferral = async () => {
    try {
      await navigator.clipboard.writeText(referralLink);
      setNotice('Lien de parrainage copié.');
    } catch {
      setNotice('Copie indisponible sur cet appareil. Sélectionnez le lien pour le copier.');
    }
  };

  return <div className="cp-app" data-testid="commercial-dashboard">
    <aside className="cp-sidebar">
      <div className="cp-brand"><span className="cp-brand-mark">O</span><strong>ComptaOrion <em>Lite</em></strong></div>
      <span className="cp-nav-caption">Mon espace</span>
      <nav className="cp-nav" aria-label="Navigation commerciale">
        <button data-testid="commercial-nav-overview" aria-current={page === 'overview' ? 'page' : undefined} onClick={() => setPage('overview')}><span>▦</span>Vue d’ensemble</button>
        <button data-testid="commercial-nav-sell" aria-current={page === 'sell' ? 'page' : undefined} onClick={() => setPage('sell')}><span>◈</span>Vendre</button>
        <button data-testid="commercial-nav-reports" aria-current={page === 'reports' ? 'page' : undefined} onClick={() => setPage('reports')}><span>▤</span>Rapports</button>
      </nav>
      <div className="cp-sidebar-bottom"><div className="cp-rep-profile"><span className="cp-avatar">{`${profile?.prenom?.[0] || ''}${profile?.nom?.[0] || ''}`.toUpperCase() || 'CO'}</span><div><strong data-testid="commercial-profile-name">{displayName}</strong><small>{profile?.region || 'Commercial'}</small></div></div><button className="cp-logout" data-testid="commercial-button-logout" onClick={logout}>Quitter mon espace <span aria-hidden="true">↗</span></button></div>
    </aside>
    <main className="cp-main">
      <header className="cp-topbar"><div className="cp-mobile-brand"><span className="cp-brand-mark">O</span><strong>ComptaOrion <em>Lite</em></strong></div><div className="cp-crumb">Espace commercial <span>/</span><strong>{page === 'reports' ? 'Rapports' : page === 'sell' ? 'Vendre' : 'Vue d’ensemble'}</strong></div><div className="cp-top-profile"><span className="cp-live-dot" /> Portefeuille personnel</div></header>
      <div className="cp-content">
        {notice && <div className="cp-notice" role="status" data-testid="commercial-status-notice">{notice}<button aria-label="Fermer le message" onClick={() => setNotice('')}>×</button></div>}
        <header className="cp-page-head"><div><span className="cp-eyebrow">{page === 'reports' ? 'Votre activité · rapport' : page === 'sell' ? 'Vendre ComptaOrion Lite' : 'Votre espace · ' + (profile?.region || 'Afrique francophone')}</span><h1>{page === 'reports' ? 'Le détail de vos résultats.' : page === 'sell' ? 'Tout pour présenter Lite.' : `Bonjour ${profile?.prenom || ''}.`}</h1><p>{page === 'reports' ? 'Choisissez une période pour consulter et exporter vos ventes et commissions.' : page === 'sell' ? 'Forfaits, démonstration, guide client et guide commercial : de quoi vendre, sans rien promettre de trop.' : 'Un aperçu net de vos recommandations, de vos ventes et de votre progression.'}</p></div>{page === 'reports' && <button className="cp-button cp-button-outline" data-testid="commercial-button-print" onClick={() => window.print()}>Imprimer le rapport</button>}</header>
        {loading ? <PortalLoading /> : error ? <PortalError message={error} retry={page === 'reports' ? loadReports : loadPortal} /> : page === 'sell' ? <SellPage codeCourt={codeCourt} referralLink={referralLink} onCopyCode={copyCode} onCopyLink={copyReferral} onOpenDemo={openDemo} /> : page === 'overview' ? <>
          <section className="cp-metrics" aria-label="Indicateurs commerciaux">
            <Metric label="Clients apportés" value={stats.total_clients} detail={`${stats.clients_actifs ?? 0} comptes actifs`} accent="coral" testId="commercial-metric-clients" />
            <Metric label="Ventes encaissées" value={money(stats.ca_encaisse)} detail={`${money(stats.ca_total)} de ventes enregistrées`} accent="sand" testId="commercial-metric-revenue" />
            <Metric label="Commissions dues" value={money(stats.commissions_dues)} detail={`${money(stats.commissions_payees)} déjà payées`} accent="ink" testId="commercial-metric-commissions" />
            <Metric label="Commissions à venir" value={money(stats.commissions_a_venir)} detail="Acquises seulement au paiement réel du client" accent="mint" testId="commercial-metric-commissions-upcoming" />
          </section>
           <section className="cp-referral"><div><span className="cp-eyebrow">Votre lien et votre code</span><h2>Un lien à partager, un code à dicter.</h2><p>Chaque inscription par ce lien, ou avec votre code saisi à l’inscription, rejoint votre portefeuille.</p></div><div className="cp-referral-tools"><div className="cp-link-copy"><input aria-label="Lien de parrainage" data-testid="commercial-referral-link" readOnly value={referralLink || 'Lien non disponible'} onFocus={(event) => event.target.select()} /><button className="cp-button cp-button-primary" data-testid="commercial-button-copy-link" disabled={!referralLink} onClick={copyReferral}>Copier le lien</button></div><div className="cp-link-copy"><input aria-label="Code commercial" data-testid="commercial-code-court" readOnly value={codeCourt || 'Code non disponible'} onFocus={(event) => event.target.select()} /><button className="cp-button cp-button-outline" data-testid="commercial-button-copy-code" disabled={!codeCourt} onClick={copyCode}>Copier le code</button></div></div></section>
          <div className="cp-overview-grid">
            <section className="cp-panel"><PanelHeader title="Mes derniers clients" detail="Entreprises associées à votre activité." /><PortalClientTable clients={(dashboard?.clients || []).slice(0, 5)} compact /></section>
            <section className="cp-panel cp-sales-panel"><PanelHeader title="Ventes récentes" detail="Ventes et commissions enregistrées." /><PortalSalesTable sales={fullSales.slice(0, 5)} compact /></section>
          </div>
           <div className="cp-commission-note"><span className="cp-note-mark">10%</span><p><strong>Un taux clair, sans surprise.</strong> Votre commission est fixée à 10 % et n’est acquise que lorsque le client a réellement payé : avant, elle est « à venir » ; après confirmation du paiement, elle est « due », puis « payée » une fois versée.</p></div>
        </> : <>
          <section className="cp-report-controls" aria-label="Période du rapport">
            <label className="cp-field">Du<input type="date" data-testid="commercial-report-from" value={from} max={to} onChange={(event) => setFrom(event.target.value)} /></label>
            <label className="cp-field">Au<input type="date" data-testid="commercial-report-to" value={to} min={from} max={today()} onChange={(event) => setTo(event.target.value)} /></label>
            <button className="cp-button cp-button-outline" data-testid="commercial-button-refresh-report" onClick={loadReports}>Actualiser</button>
            <button className="cp-button cp-button-primary" data-testid="commercial-button-export-report" disabled={!reports} onClick={reportQuery}>Exporter CSV</button>
          </section>
          <div className="cp-report-period" data-testid="commercial-report-period">Période du {date(reports?.period?.from || from)} au {date(reports?.period?.to || to)}</div>
          <section className="cp-report-metrics">
            <Metric label="Clients apportés" value={reportStats.clients ?? '—'} detail="Sur la période sélectionnée" accent="coral" testId="commercial-report-clients" />
            <Metric label="Ventes enregistrées" value={reportStats.ventes ?? '—'} detail="Toutes les ventes attribuées" accent="sand" testId="commercial-report-sales" />
            <Metric label="Ventes encaissées" value={money(reportStats.caEncaisse)} detail={`${money(reportStats.ca)} enregistrées sur la période`} accent="ink" testId="commercial-report-revenue" />
             <Metric label="Commissions dues et payées" value={money(reportStats.commissions)} detail={`${money(reportStats.commissionsAVenir)} à venir · taux fixe de 10 %`} accent="mint" testId="commercial-report-commissions" />
          </section>
          <section className="cp-panel cp-report-table"><PanelHeader title="Ventes de la période" detail={`${reportSales.length} ligne${reportSales.length === 1 ? '' : 's'} dans ce rapport.`} />{reportSales.length ? <PortalSalesTable sales={reportSales} /> : <PortalEmpty title="Aucune vente sur cette période." detail="Essayez d’élargir les dates pour retrouver vos résultats." />}</section>
        </>}
      </div>
    </main>
    <nav className="cp-mobile-nav" aria-label="Navigation mobile"><button data-testid="commercial-mobile-nav-overview" aria-current={page === 'overview' ? 'page' : undefined} onClick={() => setPage('overview')}>Vue d’ensemble</button><button data-testid="commercial-mobile-nav-sell" aria-current={page === 'sell' ? 'page' : undefined} onClick={() => setPage('sell')}>Vendre</button><button data-testid="commercial-mobile-nav-reports" aria-current={page === 'reports' ? 'page' : undefined} onClick={() => setPage('reports')}>Rapports</button><button data-testid="commercial-mobile-logout" onClick={logout}>Déconnexion</button></nav>
  </div>;
}

function Metric({ label, value, detail, accent, testId }) {
  return <article className={`cp-metric cp-metric-${accent}`} data-testid={testId}><span>{label}</span><strong>{value === undefined || value === null ? '—' : value}</strong><small>{detail}</small></article>;
}

function PanelHeader({ title, detail }) {
  return <div className="cp-panel-head"><div><h2>{title}</h2><p>{detail}</p></div></div>;
}

function PortalClientTable({ clients, compact = false }) {
  if (!clients.length) return <PortalEmpty title="Pas encore de client apporté." detail="Vos nouvelles entreprises apparaîtront ici après leur inscription." />;
  return <div className="cp-table-wrap"><table className="cp-table" data-testid="commercial-table-clients"><thead><tr><th>Entreprise</th><th>Inscription</th>{!compact && <th>Origine</th>}<th>État</th></tr></thead><tbody>{clients.map((client) => <tr key={client.id} data-testid={`commercial-row-client-${client.id}`}><td><strong>{client.entrepriseNom || 'Entreprise sans nom'}</strong></td><td>{date(client.dateInscription)}</td>{!compact && <td>{client.source || '—'}</td>}<td><span className={`cp-status cp-status-${String(client.statut || '').toLowerCase().replaceAll(' ', '-')}`}>{client.statut || 'Non renseigné'}</span></td></tr>)}</tbody></table></div>;
}

function PortalSalesTable({ sales, compact = false }) {
  if (!sales.length) return <PortalEmpty title="Aucune vente enregistrée." detail="Vos ventes apparaîtront ici dès leur attribution." />;
  return <div className="cp-table-wrap"><table className="cp-table" data-testid="commercial-table-sales"><thead><tr><th>Client</th><th>Montant</th><th>Commission</th><th>Date</th>{!compact && <th>État</th>}</tr></thead><tbody>{sales.map((sale) => <tr key={sale.id} data-testid={`commercial-row-sale-${sale.id}`}><td><strong>{sale.clientNom || 'Entreprise sans nom'}</strong></td><td className="cp-amount">{money(sale.montantVente)}</td><td className="cp-amount">{money(sale.commission)}<small className="cp-commission-state" data-testid={`commercial-sale-state-${sale.id}`}>{sale.etatCommission || ''}</small></td><td>{date(sale.dateVente)}</td>{!compact && <td><span className="cp-status">{sale.statut || 'Non renseigné'}</span></td>}</tr>)}</tbody></table></div>;
}

// Page « Vendre » : forfaits avec prix, démonstration, guide client
// et guide commercial court. Aucun secret d'entreprise, aucun
// processus interne : uniquement ce qui se dit au client, plus les
// règles de commission du commercial (10 % figés, acquise au
// paiement réel).
function SellPage({ codeCourt, referralLink, onCopyCode, onCopyLink, onOpenDemo }) {
  return <>
    <section className="cp-sell-grid" aria-label="Forfaits ComptaOrion Lite" data-testid="commercial-sell-plans">
      <article className="cp-sell-plan" data-testid="commercial-plan-services">
        <span className="cp-eyebrow">Forfait Services</span>
        <p className="cp-sell-price"><strong>2 500</strong> <span>XOF / mois</span></p>
        <p>Pour démarrer seul ou en petite équipe : 3 utilisateurs, 3 Go de stockage, toutes les fonctionnalités de Lite, dont la saisie de facture ou reçu par photo.</p>
      </article>
      <article className="cp-sell-plan" data-testid="commercial-plan-equipe">
        <span className="cp-eyebrow">Forfait Équipe</span>
        <p className="cp-sell-price"><strong>10 000</strong> <span>XOF / mois</span></p>
        <p>Pour les équipes qui grandissent : 10 utilisateurs, 10 Go de stockage, toutes les fonctionnalités de Lite, dont la saisie de facture ou reçu par photo, assistance prioritaire.</p>
      </article>
      <article className="cp-sell-plan cp-sell-offer" data-testid="commercial-sell-offer">
        <span className="cp-eyebrow">L’offre</span>
        <p className="cp-sell-price"><strong>30 jours</strong> <span>d’essai gratuit</span></p>
        <p>Puis 2 mois offerts sur l’abonnement : la facturation commence au 3e mois. L’essai démarre à la vérification de l’adresse e-mail.</p>
      </article>
    </section>

    <section className="cp-referral" data-testid="commercial-sell-tools">
      <div><span className="cp-eyebrow">Vos outils de vente</span><h2>Montrez, puis rattachez.</h2><p>Ouvrez la démonstration avec le client, partagez le guide, puis donnez votre lien ou dictez votre code : l’inscription sera rattachée à votre portefeuille.</p></div>
      <div className="cp-referral-tools">
        <div className="cp-sell-actions">
          <button className="cp-button cp-button-primary" data-testid="commercial-button-demo" onClick={onOpenDemo}>Ouvrir la démonstration</button>
          <a className="cp-button cp-button-outline" data-testid="commercial-link-guide" href="/guide" target="_blank" rel="noreferrer">Guide client</a>
          <a className="cp-button cp-button-outline" data-testid="commercial-link-plans" href="/guide#forfaits" target="_blank" rel="noreferrer">Forfaits publics</a>
        </div>
        <div className="cp-link-copy"><input aria-label="Lien de parrainage" data-testid="commercial-sell-referral-link" readOnly value={referralLink || 'Lien non disponible'} onFocus={(event) => event.target.select()} /><button className="cp-button cp-button-primary" data-testid="commercial-sell-copy-link" disabled={!referralLink} onClick={onCopyLink}>Copier le lien</button></div>
        <div className="cp-link-copy"><input aria-label="Code commercial" data-testid="commercial-sell-code" readOnly value={codeCourt || 'Code non disponible'} onFocus={(event) => event.target.select()} /><button className="cp-button cp-button-outline" data-testid="commercial-sell-copy-code" disabled={!codeCourt} onClick={onCopyCode}>Copier le code</button></div>
      </div>
    </section>

    <section className="cp-panel cp-sell-guide" data-testid="commercial-sell-guide">
      <PanelHeader title="Guide commercial" detail="Ce que vous pouvez dire, mot pour mot si besoin. La Direction d’ORIONEXA fixe les prix et les règles ci-dessous." />
      <div className="cp-sell-guide-body">
        <h3>À qui s’adresse Lite</h3>
        <p>ComptaOrion Lite est fait pour les prestataires de services — professions libérales, consultants, artisans de service — qui facturent des prestations. Ce n’est pas un logiciel d’achat-revente de marchandises : il n’y a ni stock ni achats de marchandises, et c’est un positionnement, pas une limitation. Si le client vend des marchandises, dites-le franchement et orientez-le vers la Direction d’ORIONEXA plutôt que de promettre ce que Lite ne fait pas.</p>
        <h3>Le discours, en une minute</h3>
        <ul>
          <li><b>Un seul compte client :</b> la liste des clients avec le solde dû, le relevé de chacun, et l’encaissement en une action depuis le compte client.</li>
          <li><b>Facture enregistrée, comptabilisée immédiatement :</b> dès l’enregistrement, la facture compte partout — solde du client, rapports, bilan. Rien ne reste en attente dans un coin.</li>
          <li><b>Trésorerie complète :</b> comptes de banque, de caisse et de mobile money ; paiements en espèces, virement, mobile money (TMoney / Flooz), carte et chèque, avec le numéro et la banque du chèque.</li>
          <li><b>Vos codes comptables :</b> le client définit ses propres comptes, aucun code n’est imposé ni bloqué ; les comptes habituels sont proposés par défaut.</li>
          <li><b>Dépenses des employés :</b> une dépense enregistrée est comptabilisée et payée immédiatement, en espèces ou par banque.</li>
          <li><b>Saisie par photo :</b> une facture ou un reçu d’achat est lu sur l’appareil du client, sans envoi de la photo ; il relit les champs avant confirmation.</li>
          <li><b>Exports CSV :</b> clients, factures, dépenses et écritures comptables, pour le comptable ou un auditeur.</li>
          <li><b>TVA simple :</b> 0 %, 18 % par défaut ou taux personnalisé, choisi à l’inscription.</li>
        </ul>
        <h3>Ce qu’il ne faut jamais promettre</h3>
        <ul>
          <li>Pas d’achat-revente, pas de stock, pas d’inventaire.</li>
          <li>Pas de circuit d’approbation des dépenses ni de remboursement différé : la dépense est payée immédiatement.</li>
          <li>Pas de clôture d’exercice présentée comme un bouton du quotidien.</li>
          <li>Aucun prix autre que Services 2 500 XOF/mois et Équipe 10 000 XOF/mois, aucune remise de votre initiative.</li>
        </ul>
        <h3>Comment vendre, pas à pas</h3>
        <ol>
          <li>Montrez la démonstration : une entreprise fictive complète, en lecture seule — rien ne peut y être modifié, le client peut tout parcourir.</li>
          <li>Proposez l’essai gratuit de 30 jours : le client crée son compte avec votre lien, ou saisit votre code commercial à l’inscription. L’essai démarre à la vérification de son adresse e-mail.</li>
          <li>Rappelez l’offre : après l’essai, 2 mois offerts sur l’abonnement, facturation au 3e mois.</li>
          <li>Suivez vos clients et vos ventes dans cet espace ; vos rapports par période s’exportent en CSV et s’impriment.</li>
        </ol>
        <h3>Votre commission</h3>
        <p>10 %, taux figé, non modifiable. Elle n’est acquise que lorsque le client a réellement payé : tant que le paiement n’est pas confirmé, elle est « à venir » ; une fois le paiement confirmé par la Direction d’ORIONEXA, elle devient « due », puis « payée » quand elle vous est versée. Ne promettez jamais au client un prix ou une condition en échange de votre commission.</p>
      </div>
    </section>
  </>;
}
