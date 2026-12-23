const MONTHS = {
  janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6,
  juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12,
  janv: 1, fevr: 2, avr: 4, juil: 7, sept: 9, oct: 10, nov: 11, dec: 12,
};

const GENERIC_LINES = /^(facture|facture fournisseur|facture d'achat|recu|reçu|ticket|ticket de caisse|note de frais|document|original|copie|duplicata)$/i;
const CONTACT_OR_ADDRESS = /(?:\b(?:tel|telephone|téléphone|portable|mobile|email|e-mail|courriel|site|www\.|@)\b|\b(?:rue|avenue|boulevard|quartier|bp|boite postale|boîte postale)\b|\+?\d[\d\s.-]{7,}\d)/i;
const LABEL_LINE = /^(?:date|facture|recu|reçu|reference|référence|ref|réf|numero|numéro|total|montant|tva|ht|ttc|net|solde|client|fournisseur|vendeur|emetteur|émetteur|enseigne|magasin|objet|designation|désignation|description|article|prestation|service)\b/i;

// Progression affichée pendant la lecture locale : le chargement du
// moteur et de la langue (premier usage, quelques Mo depuis Lite) compte
// pour les 10 premiers pour cent, la reconnaissance pour le reste —
// sinon l'écran reste à 0 % pendant toute l'initialisation.
export function ocrProgressPercent(message) {
  const progress = Math.max(0, Math.min(1, Number(message?.progress) || 0));
  switch (message?.status) {
    case 'loading tesseract core': return Math.round(progress * 4);
    case 'initializing tesseract': return 4 + Math.round(progress * 2);
    case 'loading language traineddata': return 6 + Math.round(progress * 3);
    case 'initializing api': return 9 + Math.round(progress);
    case 'recognizing text': return 10 + Math.round(progress * 90);
    default: return null;
  }
}

export function normalizeOcrText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanLine(value) {
  return String(value || '').replace(/\s+/g, ' ').replace(/^[\s|•·\-–—]+|[\s|]+$/g, '').trim();
}

function titleCaseSupplier(value) {
  const line = cleanLine(value).replace(/^(?:fournisseur|vendeur|emetteur|émetteur|enseigne|magasin)\s*[:\-–]\s*/i, '');
  return line.slice(0, 120);
}

function validIsoDate(year, month, day) {
  const y = Number(year); const m = Number(month); const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseDateIn(value) {
  const text = normalizeOcrText(value).replace(/[oO]/g, '0');
  let match = text.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (match) return validIsoDate(match[1], match[2], match[3]);
  match = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2}|\d{2})\b/);
  if (match) return validIsoDate(match[3].length === 2 ? `20${match[3]}` : match[3], match[2], match[1]);
  match = text.match(/\b(\d{1,2})(?:er)?\s+(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|janv|fevr|avr|juil|sept|oct|nov|dec)\.?\s+(20\d{2})\b/);
  if (match) return validIsoDate(match[3], MONTHS[match[2]], match[1]);
  return null;
}

function parseAmountToken(raw) {
  let token = String(raw || '')
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/[\u00a0\u202f]/g, ' ')
    .trim();
  if (!/\d/.test(token)) return null;
  token = token.replace(/[^\d\s.,'-]/g, '').replace(/'/g, ' ').trim();
  if (!token || token.startsWith('-')) return null;

  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  if (hasComma && hasDot) {
    const decimalSeparator = token.lastIndexOf(',') > token.lastIndexOf('.') ? ',' : '.';
    const thousandsSeparator = decimalSeparator === ',' ? '.' : ',';
    token = token.split(thousandsSeparator).join('').replace(decimalSeparator, '.');
  } else if (hasComma || hasDot) {
    const separator = hasComma ? ',' : '.';
    const parts = token.split(separator);
    const last = parts.at(-1).replace(/\s/g, '');
    if (parts.length > 2 || last.length === 3) token = parts.join('');
    else token = `${parts.slice(0, -1).join('')}.${last}`;
  }
  token = token.replace(/\s/g, '');
  const amount = Number(token);
  if (!Number.isFinite(amount) || amount <= 0 || amount >= 1e12) return null;
  return Math.round(amount * 100) / 100;
}

function amountsInLine(line) {
  const normalized = String(line || '').replace(/[\u00a0\u202f]/g, ' ');
  const matches = [...normalized.matchAll(/(?<![\w/.-])(?:\d{1,3}(?:[ .]\d{3})+(?:[,.]\d{1,2})?|\d+(?:[,.]\d{1,2})?)(?![\w/-])/g)];
  return matches.flatMap((match) => {
    const suffix = normalized.slice(match.index + match[0].length, match.index + match[0].length + 4);
    if (/^\s*%/.test(suffix)) return [];
    const amount = parseAmountToken(match[0]);
    return amount === null ? [] : [{ amount, index: match.index, raw: match[0] }];
  });
}

function amountAfterLabel(lines, patterns, { exclude = [] } = {}) {
  for (const pattern of patterns) {
    for (let i = 0; i < lines.length; i += 1) {
      const normalized = normalizeOcrText(lines[i]);
      if (!pattern.test(normalized)) continue;
      if (exclude.some((excluded) => excluded.test(normalized))) continue;
      const amounts = amountsInLine(lines[i]);
      if (amounts.length) return amounts.at(-1).amount;
      const nextAmounts = amountsInLine(lines[i + 1] || '');
      if (nextAmounts.length && !LABEL_LINE.test(cleanLine(lines[i + 1]))) return nextAmounts.at(-1).amount;
    }
  }
  return null;
}

function detectCurrency(lines, defaultCurrency) {
  const text = normalizeOcrText(lines.join(' '));
  if (/\b(?:xof|fcfa|cfa)\b|f\s*cfa|francs?\s+cfa/.test(text)) return { devise: 'XOF', detected: true };
  const known = ['EUR', 'USD', 'GBP', 'CAD', 'CHF', 'GHS', 'NGN', 'MAD', 'DZD', 'TND'];
  for (const code of known) {
    if (new RegExp(`\\b${code.toLowerCase()}\\b`).test(text)) return { devise: code, detected: true };
  }
  if (/€/.test(lines.join(' '))) return { devise: 'EUR', detected: true };
  const fallback = String(defaultCurrency || 'XOF').trim().toUpperCase();
  return { devise: ['FCFA', 'CFA'].includes(fallback) ? 'XOF' : fallback || 'XOF', detected: false };
}

function extractReference(lines) {
  const patterns = [
    /\b(?:facture|recu|ticket|piece)\s*(?:fournisseur\s*)?(?:n\s*[°ºo]?|numero|num|#)\s*[:\-]?\s*([a-z0-9][a-z0-9/_-]{2,})/i,
    /\b(?:reference|ref)\s*(?:facture|recu|piece)?\s*[:\-]?\s*([a-z0-9][a-z0-9/_-]{2,})/i,
    /\b(?:numero|num)\s*(?:de\s*)?(?:facture|recu|piece)\s*[:\-]?\s*([a-z0-9][a-z0-9/_-]{2,})/i,
    /\bn\s*[°ºo]\s*[:\-]?\s*([a-z0-9][a-z0-9/_-]{2,})/i,
  ];
  const forbidden = /^(?:fournisseur|facture|recu|ticket|date|total|montant|client|original|copie)$/i;
  for (const line of lines) {
    const normalized = normalizeOcrText(line);
    for (const pattern of patterns) {
      const match = normalized.match(pattern);
      const reference = match?.[1]?.replace(/[.,;:]+$/, '');
      if (reference && !forbidden.test(reference) && !/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(reference)) {
        return reference.toUpperCase().slice(0, 120);
      }
    }
  }
  return '';
}

function extractSupplier(lines) {
  for (const line of lines) {
    const normalized = normalizeOcrText(line);
    const explicit = normalized.match(/^(?:fournisseur|vendeur|emetteur|enseigne|magasin)\s*[:\-]\s*(.+)$/);
    if (explicit?.[1] && !GENERIC_LINES.test(cleanLine(explicit[1]))) {
      const original = cleanLine(line).replace(/^[^:\-–]+[:\-–]\s*/, '');
      return titleCaseSupplier(original);
    }
    const namedShop = cleanLine(line).match(/^(?:magasin|enseigne)\s+(.{2,})$/i);
    if (namedShop?.[1] && !CONTACT_OR_ADDRESS.test(namedShop[1])) return titleCaseSupplier(cleanLine(line));
  }
  for (const line of lines.slice(0, 8)) {
    const candidate = cleanLine(line);
    const normalized = normalizeOcrText(candidate);
    if (!candidate || candidate.length < 3 || candidate.length > 90) continue;
    if (GENERIC_LINES.test(candidate) || LABEL_LINE.test(candidate) || CONTACT_OR_ADDRESS.test(candidate)) continue;
    if (!/[a-zà-ÿ]/i.test(candidate) || amountsInLine(candidate).length) continue;
    if (/^(?:facture|recu|ticket|date|total|montant|client)\b/i.test(normalized)) continue;
    return titleCaseSupplier(candidate);
  }
  return '';
}

function extractDescription(lines, supplier) {
  for (const line of lines) {
    const normalized = normalizeOcrText(line);
    const explicit = normalized.match(/^(?:objet|designation|description|article|prestation|service)\s*[:\-]\s*(.+)$/);
    if (explicit?.[1]) {
      const original = cleanLine(line).replace(/^[^:\-–]+[:\-–]\s*/, '');
      if (original.length >= 3) return original.slice(0, 500);
    }
  }
  const text = normalizeOcrText(lines.join(' '));
  if (supplier) return `Achat chez ${supplier}`.slice(0, 500);
  if (/\brecu|ticket\b/.test(text)) return 'Dépense sur reçu';
  if (/\bfacture\b/.test(text)) return 'Dépense sur facture';
  return 'Dépense à préciser';
}

export function parsePhotoText(text, { defaultCurrency = 'XOF' } = {}) {
  const lines = String(text || '').split(/\r?\n/).map(cleanLine).filter(Boolean);
  const warnings = [];
  const supplier = extractSupplier(lines);
  const reference = extractReference(lines);

  const dateLines = lines.filter((line) => /\bdate\b/i.test(normalizeOcrText(line)));
  const dateDepense = dateLines.map(parseDateIn).find(Boolean) || lines.map(parseDateIn).find(Boolean) || null;

  const montantHT = amountAfterLabel(lines, [
    /\b(?:total|montant|sous[-\s]?total)\s*(?:ht|hors\s+taxes?)\b/,
    /\bht\b.*\b(?:total|montant)\b/,
  ]);
  const montantTVA = amountAfterLabel(lines, [
    /\b(?:montant|total)\s*(?:de\s+la\s+)?tva\b/,
    /\btva\s*(?:\d+(?:[,.]\d+)?\s*%)?\s*[:\-]/,
    /\btva\s+\d+(?:[,.]\d+)?\s*%\s+\d/,
    /^tva\b/,
    /\btva\b.*\b(?:montant|total)\b/,
  ], { exclude: [/\b(?:ht|ttc)\b/] });

  let montant = amountAfterLabel(lines, [
    /\b(?:net|montant|total|solde)\s+a\s+payer\b/,
    /\b(?:total|montant)\s+ttc\b/,
    /\bttc\s*[:\-]/,
    /\btotal\s+(?:general|facture|recu|ticket)\b/,
    /\ba\s+payer\b/,
    /^total\s*[:\-]/,
    /\btotal\b/,
  ], { exclude: [/\b(?:ht|hors\s+taxes?|tva|sous[-\s]?total|remise|acompte)\b/] });

  if (montant === null && montantHT !== null && montantTVA !== null) {
    montant = Math.round((montantHT + montantTVA) * 100) / 100;
    warnings.push('Le total TTC a été calculé à partir du HT et de la TVA lus ; vérifiez-le sur la pièce.');
  }
  if (montant !== null && montantHT !== null && montantTVA !== null) {
    const expected = Math.round((montantHT + montantTVA) * 100) / 100;
    if (Math.abs(expected - montant) > 0.01) {
      warnings.push('Le HT et la TVA lus ne donnent pas le total TTC lu ; corrigez les champs avant confirmation.');
    }
  }

  const { devise, detected: currencyDetected } = detectCurrency(lines, defaultCurrency);
  if (!currencyDetected) warnings.push(`La devise n’a pas été lue clairement ; ${devise} est proposé selon votre entreprise.`);
  if (!dateDepense) warnings.push('La date n’a pas été reconnue ; saisissez-la avant confirmation.');
  if (montant === null) warnings.push('Le total à payer n’a pas été reconnu ; saisissez-le avant confirmation.');
  if (!reference) warnings.push('La référence de la pièce n’a pas été reconnue.');
  if (!supplier) warnings.push('Le fournisseur ou l’enseigne n’a pas été reconnu.');
  const joined = normalizeOcrText(lines.join(' '));
  if (/\bfacture\s+de\s+vente\b|\bvente\s+client\b/.test(joined)) {
    warnings.push('Cette pièce semble être une vente, pas un achat ; vérifiez avant de créer une dépense.');
  }
  warnings.push('Vérifiez tous les champs : la lecture automatique peut être erronée.');

  return {
    draft: {
      description: extractDescription(lines, supplier),
      montant,
      dateDepense,
      reference,
      fournisseur: supplier,
      devise,
    },
    warnings,
    details: { montantHT, montantTVA, lines },
  };
}
