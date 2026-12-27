// Dates d'opération Lite (Cap, 27 déc. 2026) : chaque opération propose
// la date du jour, mais l'utilisateur peut saisir une autre date (par
// exemple pour reprendre un exercice 2026). Le serveur conserve la date
// choisie telle quelle — facture, paiement, dépense, écriture,
// trésorerie et rapports utilisent cette même date.
//
// Validation : format strict AAAA-MM-JJ et date réelle du calendrier
// (2026-02-31 est refusée, pas décalée en mars). Aucune interdiction
// générale des dates futures n'existait dans Lite (échéances, chèques
// postdatés, escompte…) : on n'en invente pas. Les règles propres à
// chaque opération restent appliquées par sa route (ex. note de débit
// pas avant la facture, période de rapprochement cohérente).

export function todayIso(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateError(label) {
  return Object.assign(
    new Error(`${label} est invalide. Utilisez une date réelle au format AAAA-MM-JJ.`),
    { status: 400 },
  );
}

// Résout une date d'opération envoyée par le client.
// - absente (undefined/null/'') : date du jour, sauf `nullable: true`
//   où elle reste null (ex. date d'échéance facultative) ;
// - présente : validée strictement et conservée telle quelle.
// Lève une erreur 400 si la date fournie est invalide.
export function resolveOperationDate(value, label, { nullable = false, now } = {}) {
  if (value === undefined || value === null || value === '') {
    return nullable ? null : todayIso(now);
  }
  if (!isValidIsoDate(value)) throw dateError(label);
  return value;
}

// Variante pour les champs modifiables en mise à jour (PUT) : undefined
// = champ non touché (on renvoie undefined), null/'' = effacement si
// `nullable`, sinon refusé.
export function resolveUpdatedDate(value, label, { nullable = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === '') {
    if (nullable) return null;
    throw dateError(label);
  }
  if (!isValidIsoDate(value)) throw dateError(label);
  return value;
}

// Période (rapprochement, relevés, rapports) : deux dates réelles,
// début <= fin. Renvoie [dateDebut, dateFin] validées.
export function resolveDateRange(dateDebut, dateFin, {
  debutLabel = 'La date de début',
  finLabel = 'La date de fin',
} = {}) {
  if (!isValidIsoDate(dateDebut)) throw dateError(debutLabel);
  if (!isValidIsoDate(dateFin)) throw dateError(finLabel);
  if (dateDebut > dateFin) {
    throw Object.assign(
      new Error('La date de début ne peut pas être après la date de fin.'),
      { status: 400 },
    );
  }
  return [dateDebut, dateFin];
}
