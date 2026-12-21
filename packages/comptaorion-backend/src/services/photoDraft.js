import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { AiError } from './groq.js';

export function validatePhotoHash(hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new AiError('Empreinte de photo invalide. Analysez à nouveau la photo.', 400);
  }
  return hash;
}

export function localPhotoWarnings(draft) {
  const warnings = [];
  if (!draft.montant || !draft.dateDepense || !draft.devise) {
    warnings.push('Des champs sont manquants ou incertains. Complétez-les en vérifiant la pièce.');
  }
  if (!draft.reference) warnings.push('La référence de la pièce n’a pas été reconnue.');
  if (!draft.fournisseur) warnings.push('Le fournisseur ou l’enseigne n’a pas été reconnu.');
  warnings.push('Vérifiez tous les champs : la lecture automatique peut être erronée. Cette opération prépare uniquement une dépense.');
  return warnings;
}

function text(value, max) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
export function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
export function cleanDraft(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    description: text(v.description, 500),
    montant: typeof v.montant === 'number' && Number.isFinite(v.montant) && Math.round(v.montant * 100) > 0 && Math.round(v.montant * 100) < 1e14 ? Math.round(v.montant * 100) / 100 : null,
    dateDepense: validDate(v.dateDepense) ? v.dateDepense : null,
    reference: text(v.reference, 120), fournisseur: text(v.fournisseur, 120),
    devise: ['FCFA', 'CFA'].includes(text(v.devise, 10).toUpperCase()) ? 'XOF' : text(v.devise, 10).toUpperCase(),
  };
}
export function validateConfirmedDraft(value) {
  const normalized = cleanDraft(value);
  if (!normalized.description || normalized.montant === null || !normalized.dateDepense || !normalized.devise) {
    throw new AiError('Vérifiez la description, le montant positif, la date et la devise.', 400);
  }
  return normalized;
}
export function signDraft(hash, entrepriseId, userId, key = process.env.JWT_SECRET) {
  return jwt.sign({ hash, entrepriseId, userId, purpose: 'lite-photo-expense' }, key, { algorithm: 'HS256', expiresIn: '2h', audience: 'lite-photo-confirm' });
}
export function verifyDraft(token, entrepriseId, userId, key = process.env.JWT_SECRET) {
  try {
    const draft = jwt.verify(token, key, { algorithms: ['HS256'], audience: 'lite-photo-confirm' });
    if (draft.purpose !== 'lite-photo-expense' || draft.entrepriseId !== entrepriseId || draft.userId !== userId || !/^[a-f0-9]{64}$/.test(draft.hash)) throw new Error();
    return draft.hash;
  } catch { throw new AiError('Saisie photo expirée ou non autorisée. Analysez à nouveau la photo.', 403); }
}
export const photoOperationKey = (entrepriseId, hash) => `ai-photo:${entrepriseId}:${hash}`;

const normalize = value => text(value, 1000).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const safePart = value => value.replace(/[·\r\n]/g, ' ').trim();
export function photoExpenseDescription(draft) {
  return `${draft.description}${draft.fournisseur ? ` · Fournisseur : ${safePart(draft.fournisseur)}` : ''}${draft.reference ? ` · Réf. ${safePart(draft.reference)}` : ''}`;
}

// Read the historical reference suffix too. No image, contact book or provider call.
export function probablePhotoDuplicates(draft, expenses) {
  const ref = normalize(draft.reference), supplier = normalize(draft.fournisseur);
  return expenses.flatMap(expense => {
    const description = expense.description || '';
    const reference = / · Réf\. (.*)$/.exec(description)?.[1] || '';
    const fournisseur = / · Fournisseur : (.*?)(?: · Réf\. |$)/.exec(description)?.[1] || '';
    const sameRef = Boolean(ref && normalize(reference) === ref);
    const sameDate = Boolean(draft.dateDepense && String(expense.dateDepense).slice(0, 10) === draft.dateDepense);
    const sameAmount = draft.montant !== null && Math.round(Number(expense.montant) * 100) === Math.round(draft.montant * 100);
    const sameSupplier = Boolean(supplier && normalize(fournisseur) === supplier);
    // Date + total alone are ambiguous, not proof. Different references/suppliers
    // may still be OCR errors, so show them for human review rather than suppress.
    if (!(sameRef || (sameDate && sameAmount))) return [];
    const reasons = [
      ...(sameRef ? ['reference'] : []), ...(sameDate ? ['date'] : []),
      ...(sameAmount ? ['montant'] : []), ...(sameSupplier ? ['fournisseur'] : []),
    ];
    return [{ id: expense.id, description, montant: String(expense.montant), dateDepense: String(expense.dateDepense).slice(0, 10), reference, fournisseur, reasons }];
  }).sort((a, b) => b.reasons.length - a.reasons.length || a.id - b.id);
}

function reviewDigest(hash, draft, matches) {
  return createHash('sha256').update(JSON.stringify({ hash, draft, matches })).digest('hex');
}
export function signDuplicateReview(hash, draft, matches, entrepriseId, userId, key = process.env.JWT_SECRET) {
  return jwt.sign({ purpose: 'lite-photo-duplicate-review', entrepriseId, userId, digest: reviewDigest(hash, draft, matches) },
    key, { algorithm: 'HS256', expiresIn: '2h', audience: 'lite-photo-review' });
}
export function acceptsDuplicateReview(choice, token, hash, draft, matches, entrepriseId, userId, key = process.env.JWT_SECRET) {
  if (choice !== 'create-new') return false;
  try {
    const review = jwt.verify(token, key, { algorithms: ['HS256'], audience: 'lite-photo-review' });
    return review.purpose === 'lite-photo-duplicate-review' && review.entrepriseId === entrepriseId &&
      review.userId === userId && review.digest === reviewDigest(hash, draft, matches);
  } catch { return false; }
}
