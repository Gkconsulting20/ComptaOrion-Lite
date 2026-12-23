// Décision Cap (20 déc. 2026) : Lite affiche XOF partout. Les anciennes
// valeurs FCFA/CFA encore présentes en base ou dans un import sont
// reconnues, puis normalisées en XOF à l'affichage et à l'écriture.
export function normalizeCurrency() {
  // XOF partout, y compris si une ancienne entreprise porte EUR/USD en base :
  // l'étiquette est normalisée sans convertir les montants existants.
  return 'XOF';
}

export function normalizeCurrencyText(value) {
  return typeof value === 'string' ? value.replace(/\bFCFA\b/g, 'XOF') : value;
}

export function normalizePlanDescription(value) {
  if (typeof value !== 'string') return value;
  return normalizeCurrencyText(value)
    .replace(
      'Saisie de facture ou reçu par photo, avec vérification avant enregistrement (connexion requise)',
      'Saisie de facture ou reçu par photo, lecture sur l’appareil et vérification avant enregistrement',
    );
}
