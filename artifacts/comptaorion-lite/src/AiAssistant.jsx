import React, { useEffect, useRef, useState } from 'react';
import api from './api.js';

const MAX_BYTES = 4 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export default function AiAssistant({ t, settings, notify, reload, setPage }) {
  const [file, setFile] = useState(null), [preview, setPreview] = useState(''), [fileError, setFileError] = useState('');
  const [busy, setBusy] = useState(false), [progress, setProgress] = useState(0), [error, setError] = useState('');
  const [result, setResult] = useState(null), [draft, setDraft] = useState(null), [confirmed, setConfirmed] = useState(false), [saving, setSaving] = useState(false), [done, setDone] = useState(false);
  const previewRef = useRef('');
  const [duplicateChoice, setDuplicateChoice] = useState('');

  useEffect(() => () => { if (previewRef.current) URL.revokeObjectURL(previewRef.current); }, []);

  const pick = (e) => {
    const f = e.target.files?.[0]; e.target.value = '';
    if (!f) return;
    setFileError(''); setError(''); setResult(null); setDraft(null); setConfirmed(false); setDone(false); setProgress(0); setDuplicateChoice('');
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    if (!TYPES.includes(f.type)) { setFile(null); setPreview(''); setFileError(t('Format accepté : JPEG, PNG ou WebP.', 'Accepted formats: JPEG, PNG or WebP.')); return; }
    if (f.size > MAX_BYTES) { setFile(null); setPreview(''); setFileError(t('Image trop lourde (4 Mo maximum).', 'Image too large (4 MiB maximum).')); return; }
    const url = URL.createObjectURL(f); previewRef.current = url; setFile(f); setPreview(url);
  };
  const clearPhoto = () => { if (previewRef.current) URL.revokeObjectURL(previewRef.current); previewRef.current = ''; setFile(null); setPreview(''); setProgress(0); };

  const prepareOnServer = async (local) => {
    const r = await api.post('/ai/prepare-local-photo', { hash: local.hash, draft: local.draft });
    const d = r?.data;
    if (!d?.draft || !d?.draftToken) throw new Error(t('Réponse inattendue du serveur.', 'Unexpected server response.'));
    return {
      ...d,
      hash: local.hash,
      warnings: [...new Set([...(local.warnings || []), ...(d.warnings || [])])],
    };
  };
  const showDraft = (prepared) => {
    setResult(prepared);
    setDraft({ description: prepared.draft.description || '', montant: prepared.draft.montant ?? '', dateDepense: prepared.draft.dateDepense || '', reference: prepared.draft.reference || '', fournisseur: prepared.draft.fournisseur || '', devise: prepared.draft.devise || settings?.currency || 'XOF', modePaiement: 'especes' });
    setConfirmed(false); setDuplicateChoice('');
  };
  const analyze = async () => {
    if (!file || busy) return;
    setBusy(true); setProgress(0); setError(''); setDone(false);
    try {
      const { recognizePhotoLocally } = await import('./photoOcrRunner.js');
      const local = await recognizePhotoLocally(file, {
        defaultCurrency: settings?.currency || 'XOF',
        onProgress: setProgress,
      });
      try {
        showDraft(await prepareOnServer(local));
      } catch (serverError) {
        // La lecture reste utilisable hors connexion ; seule la vérification
        // des doublons et l’enregistrement attendent le retour du serveur.
        showDraft({
          ...local,
          draftToken: null,
          matches: [],
          reviewToken: null,
          duplicate: false,
          warnings: [...new Set([...(local.warnings || []), t('Connexion requise pour vérifier les doublons et enregistrer la dépense.', 'A connection is required to check duplicates and save the expense.')])],
        });
        setError(serverError?.message || t('Vérification des doublons indisponible pour le moment.', 'Duplicate checking is unavailable right now.'));
      }
    } catch {
      setError(t('Lecture impossible. Essayez une photo nette, droite et bien éclairée, ou saisissez la dépense manuellement.', 'Reading failed. Try a sharp, straight, well-lit photo, or enter the expense manually.'));
    } finally { setBusy(false); }
  };
  const retryPreparation = async () => {
    if (!result?.hash || !draft || busy) return;
    setBusy(true); setError('');
    try {
      const local = {
        hash: result.hash,
        draft: { description: draft.description.trim(), montant: draft.montant === '' ? null : Number(draft.montant), dateDepense: draft.dateDepense || null, reference: draft.reference.trim(), fournisseur: draft.fournisseur.trim(), devise: draft.devise.trim() },
        warnings: result.warnings || [],
      };
      showDraft(await prepareOnServer(local));
    } catch (e) {
      setError(e?.message || t('Vérification des doublons indisponible pour le moment.', 'Duplicate checking is unavailable right now.'));
    } finally { setBusy(false); }
  };
  const edit = (changes) => { setDraft(d => ({ ...d, ...changes })); setConfirmed(false); setDuplicateChoice(''); setResult(r => ({ ...r, matches: [], reviewToken: null })); };
  const hasMatches = Boolean(result?.matches?.length);
  const keepExisting = () => {
    setResult(null); setDraft(null); setConfirmed(false); setDuplicateChoice(''); setError(''); clearPhoto();
    notify(t('Saisie abandonnée. Les dépenses existantes restent inchangées.', 'Entry discarded. Existing expenses are unchanged.'));
    setPage('expenses');
  };
  const valid = draft && draft.description.trim() && Number.isFinite(Number(draft.montant)) && Number(draft.montant) > 0 && draft.devise.trim() && /^\d{4}-\d{2}-\d{2}$/.test(draft.dateDepense);
  const confirm = async () => {
    if (!valid || !confirmed || !result?.draftToken || result?.duplicate || (hasMatches && duplicateChoice !== 'create-new')) return;
    if (!navigator.onLine) { setError(t('Cette opération nécessite une connexion.', 'This operation requires a connection.')); return; }
    setSaving(true); setError('');
    try {
      await api.post('/ai/confirm', { draftToken: result.draftToken, confirmed: true, duplicateChoice, reviewToken: result.reviewToken, modePaiement: draft.modePaiement, draft: { description: draft.description.trim(), montant: Number(draft.montant), dateDepense: draft.dateDepense, reference: draft.reference.trim(), fournisseur: draft.fournisseur.trim(), devise: draft.devise } });
      setDone(true); setResult(null); setDraft(null); setConfirmed(false); clearPhoto(); notify(t('Dépense enregistrée', 'Expense saved')); reload();
    } catch (e) {
      if (e?.status === 409 && e.data?.code === 'PHOTO_DUPLICATES') {
        setResult(r => ({ ...r, matches: e.data.matches, reviewToken: e.data.reviewToken }));
        setDuplicateChoice(''); setConfirmed(false);
      }
      setError(e?.message || t('Enregistrement impossible. La saisie est conservée à l’écran.', 'Could not save. Your entry is kept on screen.'));
    }
    finally { setSaving(false); }
  };

  return <>
    <div className="lite-page-head"><div><span className="eyebrow">{t('Assistant', 'Assistant')}</span><h1>{t('Saisie par photo', 'Photo entry')}</h1><p className="muted">{t('Photographiez une facture ou un reçu d’achat pour préparer une dépense.', 'Photograph a purchase invoice or receipt to prepare an expense.')}</p></div></div>
    <section className="ai-card">
      <div className="ai-status"><span>{t('Lecture sur votre appareil : la photo n’est ni envoyée ni conservée.', 'Reading happens on your device: the photo is neither sent nor stored.')}</span></div>
      <p className="ai-note">{t('Seules les factures et reçus d’achat sont pris en charge, pas les ventes ni les encaissements. Au premier usage, les ressources de lecture sont téléchargées depuis Lite puis mises en cache sur l’appareil. Seuls les champs proposés et l’empreinte de la photo sont transmis pour vérifier les doublons avant enregistrement.', 'Only purchase invoices and receipts are supported, not sales or payments. On first use, reading resources are downloaded from Lite and then cached on the device. Only the proposed fields and the photo fingerprint are sent to check duplicates before saving.')}</p>
      <div className="ai-pick">
        <label className="outline ai-file">{t('Prendre une photo', 'Take a photo')}<input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={pick} disabled={busy || saving} hidden /></label>
        <label className="outline ai-file">{t('Choisir un fichier', 'Choose a file')}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={pick} disabled={busy || saving} hidden /></label>
      </div>
      {fileError && <div className="auth-message auth-error" role="alert">{fileError}</div>}
      {preview && <div className="ai-preview"><img src={preview} alt={t('Aperçu local de la photo', 'Local photo preview')} /><button className="text-button" disabled={busy || saving} onClick={clearPhoto}>{t('Retirer la photo', 'Remove photo')}</button></div>}
      {file && !draft && <>
        <button className="primary" disabled={busy} onClick={analyze}>{busy ? t(`Lecture en cours… ${progress} %`, `Reading… ${progress}%`) : t('Lire la photo', 'Read photo')}</button>
        {busy && <progress max="100" value={progress} style={{ display: 'block', width: '100%', marginTop: 12 }} />}
      </>}
    </section>
    {error && <div className="auth-message auth-error" role="alert">{error}</div>}
    {done && <div className="auth-message auth-success" role="status">{t('La dépense a été enregistrée et vos données sont à jour.', 'The expense was saved and your data is up to date.')} <button className="text-button" onClick={() => setPage('expenses')}>{t('Voir les dépenses', 'View expenses')}</button></div>}
    {draft && <section className="ai-card">
      <h2 className="subheading">{t('Dépense à confirmer', 'Expense to confirm')}</h2>
      {result.duplicate && <div className="auth-message auth-error" role="alert">{t('Cette dépense semble déjà enregistrée. La confirmation est bloquée pour éviter un doublon.', 'This expense seems already saved. Confirmation is blocked to avoid a duplicate.')}</div>}
      {result.warnings?.map((w, i) => <div className="auth-message ai-warning" key={i}>{w}</div>)}
      {hasMatches && <div className="auth-message ai-warning" role="alert">
        <h3>{t('Dépenses déjà enregistrées à vérifier', 'Review existing expenses')}</h3>
        <p>{t('Ces correspondances ne prouvent pas un doublon. Deux achats légitimes peuvent avoir la même date et le même montant. Aucune dépense ne sera fusionnée ou supprimée.', 'These matches do not prove a duplicate. Two legitimate purchases can have the same date and amount. No expenses will be merged or deleted.')}</p>
        <ul>{result.matches.map(match => <li key={match.id}>
          <strong>#{match.id} — {match.description}</strong><br />
          {match.dateDepense} · {match.montant} {settings?.currency || draft.devise}
          <br />{t('Champs communs : ', 'Matching fields: ')}{match.reasons.map(reason => ({ reference: t('référence', 'reference'), date: t('date', 'date'), montant: t('montant', 'amount'), fournisseur: t('fournisseur', 'supplier') })[reason] || reason).join(', ')}
        </li>)}</ul>
        <button type="button" className="outline" disabled={saving} onClick={keepExisting}>{t('Déjà saisi : abandonner cette saisie', 'Already recorded: discard this draft')}</button>
        <label className="ai-check"><input type="checkbox" checked={duplicateChoice === 'create-new'} disabled={saving} onChange={e => { setDuplicateChoice(e.target.checked ? 'create-new' : ''); setConfirmed(false); }} /><span>{t('Il s’agit d’un achat distinct. Je souhaite créer une nouvelle dépense malgré ces correspondances.', 'This is a separate purchase. I want to create a new expense despite these matches.')}</span></label>
      </div>}
      <form className="lite-form" onSubmit={e => { e.preventDefault(); confirm(); }}><fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 16, minWidth: 0 }}>
        <label>{t('Description', 'Description')}<input required value={draft.description} onChange={e => edit({ description: e.target.value })} /></label>
        <label>{t('Fournisseur / enseigne (facultatif)', 'Supplier / business (optional)')}<input maxLength={120} value={draft.fournisseur} onChange={e => edit({ fournisseur: e.target.value })} /></label>
        <div className="form-split">
          <label>{t('Montant', 'Amount')}<input type="number" min="0.01" step="0.01" required value={draft.montant} onChange={e => edit({ montant: e.target.value })} /></label>
          <label>{t('Date', 'Date')}<input type="date" required value={draft.dateDepense} onChange={e => edit({ dateDepense: e.target.value })} /></label>
        </div>
        <label>{t('Mode de paiement', 'Payment method')}<select value={draft.modePaiement} onChange={e => edit({ modePaiement: e.target.value })}><option value="especes">{t('Espèces', 'Cash')}</option><option value="banque">{t('Banque / virement', 'Bank / transfer')}</option></select></label>
        <div className="form-split">
          <label>{t('Référence', 'Reference')}<input value={draft.reference} onChange={e => edit({ reference: e.target.value })} /></label>
          <label>{t('Devise', 'Currency')}<input required placeholder={t('Ex. XOF, EUR', 'E.g. XOF, EUR')} value={draft.devise} onChange={e => edit({ devise: e.target.value })} /></label>
        </div>
        <label className="ai-check"><input type="checkbox" checked={confirmed} disabled={result.duplicate} onChange={e => setConfirmed(e.target.checked)} /><span>{t('Je confirme avoir relu ces informations et je souhaite créer cette dépense.', 'I confirm I reviewed this information and want to create this expense.')}</span></label>
        <p className="muted">{t('Les correspondances sont vérifiées à nouveau lors de l’enregistrement, y compris après une correction.', 'Matches are checked again when saving, including after edits.')}</p>
        {!result.draftToken && <button type="button" className="outline" disabled={busy || saving} onClick={retryPreparation}>{busy ? t('Vérification…', 'Checking…') : t('Vérifier les doublons', 'Check duplicates')}</button>}
        <button className="primary wide" disabled={!valid || !confirmed || saving || !result.draftToken || result.duplicate || (hasMatches && duplicateChoice !== 'create-new')}>{saving ? t('Enregistrement…', 'Saving…') : t('Enregistrer la dépense', 'Save expense')}</button>
      </fieldset></form>
    </section>}
  </>;
}
