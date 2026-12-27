import { Link } from 'wouter';
import './guide.css';

const features = [
  ['Aujourd’hui', 'Solde du jour en grand, ventes, dépenses et comptes à recevoir ; une seule action principale : créer une facture.'],
  ['Client', 'Clients (avec termes de paiement), factures (chaque ligne doit avoir une description ; une facture enregistrée est comptabilisée immédiatement), compte client (relevé, soldes dus, encaissement, relance, analyse), prestations, reçus et rapports. Les factures affichent leur total et se filtrent par statut. Un encaissement par virement, mobile money ou carte sans compte bancaire désigné n’enregistre aucun mouvement de trésorerie : un avertissement l’indique — désignez le compte dans Trésorerie, ou activez « Exiger un compte bancaire » dans les Réglages pour refuser ces paiements sans compte désigné. Les encaissements en espèces vont à la Caisse automatiquement.'],
  ['Prestations', 'Catalogue de prestations et tarifs, sous-module du module Client. Aucun stock : Lite est réservé aux services.'],
  ['Fournisseur', 'Fournisseurs (avec termes de paiement), factures fournisseurs, décaissements, relevés et saisie par photo. Une facture fournisseur enregistrée est comptabilisée immédiatement (charge, TVA déductible et dette fournisseur) et payable aussitôt ; une saisie abandonnée avant enregistrement n’est pas conservée. Un décaissement par virement, mobile money ou carte sans compte bancaire désigné n’enregistre aucun mouvement de trésorerie : un avertissement l’indique.'],
  ['Trésorerie', 'Comptes bancaires, de caisse et de mobile money, mouvements (lecture seule, entrées en vert et sorties en rouge), grand livre (consultation et saisie d’écriture équilibrée), rapprochement bancaire et états financiers. Un décaissement en espèces est refusé quand le solde de la caisse est insuffisant : la caisse ne devient jamais négative — enregistrez d’abord le solde d’ouverture ou un encaissement.'],
  ['Dépenses', 'Dépenses des employés uniquement. Une dépense enregistrée est comptabilisée immédiatement et payée en espèces ou par banque : il n’y a ni circuit d’approbation ni remboursement ultérieur dans Lite.'],
  ['Dates des opérations', 'Chaque opération propose la date du jour, modifiable avant enregistrement : date de facture et d’échéance, date de paiement ou d’encaissement, date de dépense (y compris par photo), facture fournisseur et décaissement, dépôt de chèque, note de débit, écriture au grand livre, période et date de validation du rapprochement bancaire, date d’embauche. La date choisie est conservée telle quelle : écritures, trésorerie, grand livre, relevés et états financiers de la période l’utilisent. Vous pouvez donc reprendre un exercice passé en saisissant ses vraies dates. Une date impossible (par exemple le 31 février) est refusée.'],
  ['TVA', 'Taux choisi à l’inscription : 0 %, 18 % (par défaut) ou taux personnalisé. À la saisie d’une facture, le total hors taxes, la TVA calculée et le total TTC s’affichent avant l’enregistrement ; la liste des factures et les reçus affichent le total TTC.'],
  ['Modes de paiement', 'Espèces, virement, mobile money (TMoney / Flooz), carte bancaire et chèque — avec numéro et banque du chèque quand le paiement est fait par chèque.'],
  ['Employés', 'Annuaire des employés dans le module Dépenses. Un employé peut être lié à son compte utilisateur, si vous le souhaitez — aucune liaison automatique n’est imposée.'],
  ['Saisie par photo', 'Préparer une dépense à partir d’une facture ou d’un reçu (photo JPEG, PNG ou WebP). La photo est lue sur votre appareil et n’est ni envoyée ni conservée ; vous relisez et corrigez les champs avant confirmation. Au premier usage, les ressources de lecture sont téléchargées depuis Lite puis mises en cache.'],
  ['Reçus et rapports', 'Rapport du jour, reçus, relevé du solde dû par client, état de résultat et bilan. Impression ou enregistrement en PDF. Exports CSV depuis Client → Rapports : clients, factures, dépenses et écritures comptables (date, journal, numéro, libellé, compte, débit, crédit), pour votre comptable ou un auditeur.'],
  ['Hors connexion', 'Ventes et dépenses mises en attente sur l’appareil sans réseau, puis synchronisées au retour de la connexion.'],
  ['Réglages', 'Informations de l’entreprise, comptes comptables configurables (ci-dessous), langue et devise d’affichage, utilisateurs, abonnement (l’essai gratuit s’y affiche avec ses dates et un montant de 0 ; le nom du forfait s’affiche pour les abonnements payants), sécurité (changement de mot de passe, sessions affichées sans adresse IP ni détail technique), installation sur l’écran d’accueil du téléphone.'],
  ['Comptes comptables configurables', 'Vous définissez vos codes : le logiciel ne bloque aucun numéro de compte. Dans Réglages → Comptes comptables, chaque compte utilisé par les écritures automatiques (ventes, clients, fournisseurs, TVA collectée et déductible, banque, caisse, chèques à encaisser, charges par catégorie, personnel, capital, résultat de l’exercice…) peut être remplacé par le code de votre choix, choisi dans votre plan comptable ou saisi librement. Par défaut, les comptes SYSCOHADA habituels s’appliquent (par exemple ventes 701 — remplacez-le par 705 si vous vendez des prestations de services). Le changement vaut pour les prochaines écritures ; les écritures déjà enregistrées ne sont pas modifiées.'],
  ['Comportements de trésorerie réglables', 'Deux interrupteurs dans Réglages → Comptes comptables. « Exiger un compte bancaire pour virement, mobile money et carte » : par défaut, un paiement sans compte désigné est enregistré avec un avertissement et sans mouvement de trésorerie ; activé, il est refusé tant qu’aucun compte n’est désigné. « Bloquer le découvert sur les comptes bancaires » : par défaut, un compte bancaire peut devenir négatif ; activé, un décaissement supérieur au solde du compte désigné est refusé. Dans tous les cas, la caisse ne devient jamais négative.'],
];

const plans = [
  {
    nom: 'Services',
    prix: '2 500',
    devise: 'XOF / mois',
    description: 'Pour démarrer seul ou en petite équipe.',
    points: [
      '3 utilisateurs',
      '3 Go de stockage',
      'Toutes les fonctionnalités de ComptaOrion Lite : clients, fournisseurs, trésorerie, dépenses, TVA, rapports',
      'Saisie de facture ou reçu par photo, avec lecture sur l’appareil et vérification avant enregistrement',
    ],
  },
  {
    nom: 'Équipe',
    prix: '10 000',
    devise: 'XOF / mois',
    description: 'Pour les équipes qui grandissent.',
    points: [
      '10 utilisateurs',
      '10 Go de stockage',
      'Toutes les fonctionnalités de ComptaOrion Lite : clients, fournisseurs, trésorerie, dépenses, TVA, rapports',
      'Saisie de facture ou reçu par photo, avec lecture sur l’appareil et vérification avant enregistrement',
      'Assistance prioritaire',
    ],
  },
];

export default function UserGuide() {
  return (
    <main className="user-guide-page">
      <header className="guide-header">
        <Link className="guide-brand" href="/">
          <img src="/logo-comptaorion.png" alt="" />
          <span>ComptaOrion <b>Lite</b></span>
        </Link>
        <div className="guide-header-actions">
          <button className="guide-print" type="button" onClick={() => window.print()}>Imprimer / enregistrer en PDF</button>
          <Link className="guide-back" href="/">Retour à l’application</Link>
        </div>
      </header>

      <section className="guide-hero">
        <span className="guide-kicker">Guide client · mis à jour le 21 décembre 2026</span>
        <h1>Votre activité, simplement.</h1>
        <p>ComptaOrion Lite est conçu pour les prestataires de services — professions libérales, consultants, artisans de service, etc. — et non pour les activités d’achat-revente de marchandises. Il n’y a donc ni stock ni achats de marchandises dans Lite : ce n’est pas une limitation, c’est le positionnement du logiciel.</p>
        <div className="guide-callout">
          <strong>Essai gratuit de 30 jours, puis 2 mois offerts</strong>
          <span>L’essai de 30 jours démarre le jour où vous vérifiez votre adresse e-mail. Si vous vous abonnez après l’essai, les 2 premiers mois de l’abonnement sont offerts : la facturation commence au 3e mois.</span>
          <a href="#forfaits">Voir les forfaits : Services 2 500 XOF/mois · Équipe 10 000 XOF/mois</a>
        </div>
      </section>

      <div className="guide-content">
        <section className="guide-section" id="demarrage">
          <div>
            <h2>Guide de démarrage</h2>
            <ol>
              <li><b>Découvrez la démo figée :</b> sur la page d’accueil, « Essayer la démo » ouvre une entreprise fictive complète en lecture seule. Parcourez les modules Aujourd’hui, Client, Fournisseur, Trésorerie, Dépenses et Réglages pour voir les fonctionnalités avec des données d’exemple — rien ne peut y être modifié.</li>
              <li><b>Créez votre compte :</b> « Créer un compte », puis renseignez votre nom d’utilisateur, votre adresse e-mail, un mot de passe d’au moins 12 caractères, le nom de votre entreprise et votre taux de TVA (0 %, 18 % par défaut, ou taux personnalisé).</li>
              <li><b>Vérifiez votre adresse e-mail :</b> saisissez le code à 6 chiffres reçu par e-mail. Votre essai gratuit de 30 jours démarre à cette vérification.</li>
              <li><b>Configurez votre entreprise :</b> dans Réglages, complétez les informations de l’entreprise et, si vos codes diffèrent des comptes SYSCOHADA habituels, ajustez vos comptes comptables (ventes, TVA, banque, caisse…) — aucun code n’est bloqué ; dans Trésorerie, créez vos comptes de banque, de caisse et de mobile money, avec leurs soldes d’ouverture.</li>
              <li><b>Première vente :</b> dans Client, créez un client et vos prestations, émettez une facture, puis enregistrez l’encaissement depuis le compte client.</li>
              <li><b>Au quotidien :</b> saisissez vos factures fournisseurs et décaissements dans Fournisseur, les dépenses des employés dans Dépenses, puis suivez le solde du jour, les reçus, le grand livre, le rapprochement bancaire et les rapports.</li>
            </ol>
            <div className="guide-final-actions">
              <Link className="guide-back guide-back-primary" href="/">Commencer l’essai gratuit de 30 jours</Link>
            </div>
          </div>
        </section>

        <section className="guide-section" id="forfaits">
          <div>
            <h2>Nos forfaits</h2>
            <p>Deux forfaits mensuels, en XOF. Essai gratuit de 30 jours à partir de la vérification de votre adresse e-mail, puis 2 mois offerts sur l’abonnement : la facturation commence au 3e mois.</p>
            <div className="guide-plans">
              {plans.map((plan) => (
                <article className="guide-plan" key={plan.nom}>
                  <h3>{plan.nom}</h3>
                  <p className="guide-plan-price"><strong>{plan.prix}</strong> <span>{plan.devise}</span></p>
                  <p className="guide-plan-description">{plan.description}</p>
                  <ul>
                    {plan.points.map((point) => <li key={point}>{point}</li>)}
                  </ul>
                </article>
              ))}
            </div>
            <div className="guide-final-actions">
              <Link className="guide-back guide-back-primary" href="/">Essayer gratuitement 30 jours</Link>
            </div>
          </div>
        </section>

        <section className="guide-section">
          <div>
            <h2>Liste des fonctionnalités</h2>
            <ul>
              {features.map(([title, text]) => <li key={title}><b>{title} : </b>{text}</li>)}
            </ul>
            <div className="guide-final-actions">
              <Link className="guide-back guide-back-primary" href="/">Ouvrir ComptaOrion Lite</Link>
              <button className="guide-print guide-print-secondary" type="button" onClick={() => window.print()}>Imprimer ce guide</button>
            </div>
          </div>
        </section>

        <section className="guide-section" id="verification-email">
          <div>
            <h2>Vérification de votre adresse e-mail</h2>
            <p>À l’inscription, un code à 6 chiffres est envoyé à votre adresse e-mail. Vous devez le saisir pour activer votre compte : tant que l’adresse n’est pas vérifiée, la connexion est refusée. Le code est valable 15 minutes ; après 5 tentatives incorrectes, il est invalidé et un nouveau code doit être demandé. Un nouveau code peut être renvoyé après 60 secondes (3 renvois maximum par heure). Si vous vous êtes trompé d’adresse, vous pouvez la corriger avant de demander un nouveau code.</p>
            <p>Votre essai gratuit de 30 jours démarre le jour où vous vérifiez votre adresse e-mail, pas le jour de l’inscription. Un compte dont l’adresse n’est jamais vérifiée ne peut pas se connecter tant que la vérification n’est pas faite. Les comptes créés par le propriétaire d’une entreprise pour ses collaborateurs, et les entreprises de démonstration, ne sont pas concernés par cette vérification.</p>
            <p>La démonstration publique (« Essayer la démo ») présente une entreprise fictive complète — clients, factures, fournisseurs, trésorerie, dépenses et rapports — avec des données figées en lecture seule : vous pouvez tout consulter, mais rien modifier. Pour saisir vos propres données, créez votre compte : l’essai gratuit de 30 jours démarre à la vérification de votre adresse e-mail.</p>
          </div>
        </section>
      </div>

      <footer className="guide-footer">ComptaOrion Lite · Guide de démarrage et liste des fonctionnalités</footer>
    </main>
  );
}
