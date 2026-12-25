const functions = require("firebase-functions/v1");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { Resend } = require("resend");
const { defineSecret } = require("firebase-functions/params");
const { onDocumentUpdated, onDocumentCreated } = require("firebase-functions/v2/firestore");

initializeApp();

// Doit correspondre a la constante ADMIN utilisee dans admin.html
const ADMIN_EMAIL = "giftformenow@gmail.com";
const SITE_URL = "https://appdzexchange.com";
const SENDER = "AppDz Exchange <noreply@appdzexchange.com>";

/**
 * Supprime DEFINITIVEMENT un utilisateur : son compte Firebase Authentication
 * (ce que le client ne peut pas faire lui-meme pour un autre utilisateur)
 * ET sa fiche Firestore. Reserve a l'administrateur.
 */
exports.deleteUserAccount = functions.https.onCall(async (data, context) => {
  if (!context.auth || context.auth.token.email !== ADMIN_EMAIL) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Reserve a l'administrateur."
    );
  }

  const uid = data && data.uid;
  if (!uid || typeof uid !== "string") {
    throw new functions.https.HttpsError("invalid-argument", "uid manquant.");
  }
  if (uid === context.auth.uid) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Impossible de supprimer son propre compte admin."
    );
  }

  await getFirestore().collection("users").doc(uid).delete().catch(() => {});
  await getAuth().deleteUser(uid);
  return { ok: true };
});

/* ──────────────────────────────────────────────────────────────────────
 * Notifications email aux UTILISATEURS (nouveau message ticket, changement
 * de statut d'un transfert), envoyees via Resend (service tiers gratuit)
 * depuis noreply@appdzexchange.com — l'utilisateur ne voit jamais l'email
 * gmail personnel de l'admin.
 * La cle API Resend est stockee dans Secret Manager (jamais dans le code) :
 *   firebase functions:secrets:set RESEND_API_KEY
 * ────────────────────────────────────────────────────────────────────── */

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");

let _resend = null;
function getResend() {
  if (!_resend) {
    _resend = new Resend(RESEND_API_KEY.value());
  }
  return _resend;
}

// Echappe le texte saisi par un utilisateur avant de l'inserer dans un email HTML.
function escapeHtml(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Emails du chat : seulement si le message n'est pas lu.
// 1. On attend 1 minute : si le message est lu entre-temps, aucun email.
// 2. Un seul email tant que la conversation n'a pas ete ouverte
//    (un rappel est possible 3 heures apres le dernier email).
// 3. Plus aucun email de chat si le quota Resend du jour est presque atteint
//    (on garde de la marge pour les emails de transfert).
const CHAT_WAIT_MS = 60 * 1000;
const CHAT_REMINDER_MS = 3 * 60 * 60 * 1000;
const CHAT_DAILY_LIMIT = 80;
const millis = (t) => (t && t.toMillis ? t.toMillis() : 0);

// Vrai si un email est deja parti pour les messages non lus en cours
async function chatAlreadyMailed(ticketRef, from, readField, last) {
  if (!last || Date.now() - last >= CHAT_REMINDER_MS) return false;
  const unread = await ticketRef.collection("messages").where("from", "==", from).where(readField, "==", false).get();
  return unread.docs.some((m) => millis(m.data().timestamp) <= last);
}

// Attend, puis renvoie le ticket s'il faut envoyer un email, sinon null.
async function chatMailTicket(event, from, readField, mailField) {
  const db = getFirestore();
  const ticketRef = db.collection("tickets").doc(event.params.ticketId);
  try {
    const before = await ticketRef.get();
    if (!before.exists) return null;
    if (await chatAlreadyMailed(ticketRef, from, readField, millis(before.data()[mailField]))) return null;

    await new Promise((resolve) => setTimeout(resolve, CHAT_WAIT_MS));

    const msg = await event.data.ref.get();
    if (!msg.exists || msg.data()[readField] === true) return null;

    const u = await db.collection("config").doc("resendUsage").get();
    if (u.exists) {
      const d = u.data();
      const now = new Date();
      const dayKey = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0") + "-" + String(now.getUTCDate()).padStart(2, "0");
      if (d.currentDay === dayKey && (d.sentToday || 0) >= CHAT_DAILY_LIMIT) return null;
    }
    // Transaction : si plusieurs messages arrivent ensemble, un seul envoie l'email
    return await db.runTransaction(async (tr) => {
      const t = await tr.get(ticketRef);
      if (!t.exists) return null;
      if (await chatAlreadyMailed(ticketRef, from, readField, millis(t.data()[mailField]))) return null;
      tr.update(ticketRef, { [mailField]: FieldValue.serverTimestamp() });
      return t.data();
    });
  } catch (e) {
    console.error("chatMailTicket error:", e);
    return null;
  }
}

// Petit gabarit HTML sobre, aux couleurs du site, avec un bouton vers l'espace perso.
// Le detail (montant, motif, message complet, etc.) n'est jamais inclus dans l'email :
// on incite l'utilisateur a se connecter sur son espace pour le consulter.
function renderEmailHtml(lang, title, message, btnUrl, btnText) {
  const isAr = lang === "ar";
  const dir = isAr ? "rtl" : "ltr";
  const align = isAr ? "right" : "left";
  const btnLabel = btnText || (isAr ? "الدخول إلى مساحتي الشخصية" : "Accéder à mon espace");
  const btnHref = escapeHtml(btnUrl || (SITE_URL + "/auth.html"));
  const footer = isAr
    ? "AppDz Exchange — هذه رسالة آلية، الرجاء عدم الرد عليها."
    : "AppDz Exchange — Ceci est un message automatique, merci de ne pas y répondre.";
  return (
    '<div dir="' + dir + '" style="direction:' + dir + ';text-align:' + align + ';' +
    'font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;' +
    'background:#f4f6fb;padding:24px;border-radius:12px;">' +
      '<div style="background:#ffffff;border-radius:10px;padding:24px;' +
      'box-shadow:0 2px 8px rgba(0,0,0,0.06);">' +
        '<h2 style="margin:0 0 12px;color:#1a2b4c;font-size:20px;">' + title + "</h2>" +
        '<p style="margin:0 0 20px;color:#3a4356;font-size:15px;line-height:1.6;">' + message + "</p>" +
        '<a href="' + btnHref + '" target="_blank" style="display:inline-block;' +
        "background:#1a56db;color:#ffffff;text-decoration:none;padding:12px 24px;" +
        'border-radius:8px;font-size:15px;font-weight:bold;">' + btnLabel + "</a>" +
      "</div>" +
      '<p style="margin:16px 0 0;color:#8a92a6;font-size:12px;">' + footer + "</p>" +
    "</div>"
  );
}

// Compteur d'envois Resend (jour + mois), pour suivre le forfait gratuit
// (100/jour, 3000/mois) depuis l'interface admin. Se reinitialise tout seul
// quand on change de jour/mois.
async function incrementResendCounter() {
  try {
    var now = new Date();
    var monthKey = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
    var dayKey = monthKey + "-" + String(now.getUTCDate()).padStart(2, "0");
    var ref = getFirestore().collection("config").doc("resendUsage");
    await getFirestore().runTransaction(async (tx) => {
      var snap = await tx.get(ref);
      var data = snap.exists ? snap.data() : {};
      var sentMonth = (data.currentMonth === monthKey) ? (data.sentThisMonth || 0) + 1 : 1;
      var sentDay = (data.currentDay === dayKey) ? (data.sentToday || 0) + 1 : 1;
      var sentTotal = (data.sentTotal || 0) + 1;
      tx.set(ref, {
        sentTotal: sentTotal,
        sentThisMonth: sentMonth,
        currentMonth: monthKey,
        sentToday: sentDay,
        currentDay: dayKey,
        lastUpdated: now
      }, { merge: true });
    });
  } catch (e) {
    console.error("incrementResendCounter error:", e);
  }
}

async function sendUserNotification(to, lang, subject, title, message) {
  if (!to) return;
  try {
    const result = await getResend().emails.send({
      from: SENDER,
      to: to,
      subject: subject,
      html: renderEmailHtml(lang, title, message)
    });
    if (result && result.error) {
      console.error("sendUserNotification error:", result.error);
    } else {
      await incrementResendCounter();
    }
  } catch (e) {
    console.error("sendUserNotification error:", e);
  }
}

// Mail de confirmation d'inscription envoye via Resend (noreply@appdzexchange.com)
// au lieu de l'expediteur Firebase par defaut, souvent classe en spam.
// Le lien est genere cote serveur (Admin SDK) et envoye uniquement a l'adresse
// du compte connecte. Au plus 1 envoi par minute et par utilisateur.
const VERIF_COOLDOWN_MS = 60 * 1000;
exports.sendVerificationEmail = functions
  .runWith({ secrets: [RESEND_API_KEY] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Connexion requise.");
    }
    // L'administrateur peut renvoyer le mail de confirmation a un utilisateur precis.
    const isAdminCaller = context.auth.token && context.auth.token.email === ADMIN_EMAIL;
    const uid = (isAdminCaller && data && typeof data.uid === "string" && data.uid) ? data.uid : context.auth.uid;
    let lang = data && data.lang === "ar" ? "ar" : "fr";
    if (uid !== context.auth.uid) {
      try {
        const us = await getFirestore().collection("users").doc(uid).get();
        if (us.exists && us.data().lang === "ar") lang = "ar";
      } catch (e) {}
    }
    const user = await getAuth().getUser(uid);
    if (!user.email) {
      throw new functions.https.HttpsError("failed-precondition", "Aucune adresse email.");
    }
    if (user.emailVerified) return { ok: true, already: true, email: user.email };

    const ref = getFirestore().collection("verifMail").doc(uid);
    const snap = await ref.get();
    const last = snap.exists ? Number(snap.data().at) || 0 : 0;
    if (last && Date.now() - last < VERIF_COOLDOWN_MS) {
      throw new functions.https.HttpsError("resource-exhausted", "Veuillez patienter une minute.");
    }
    // Quota Resend du jour presque atteint : on laisse le client utiliser l'envoi Firebase.
    try {
      const u = await getFirestore().collection("config").doc("resendUsage").get();
      const d = u.exists ? u.data() : {};
      const now = new Date();
      const dayKey = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0") + "-" + String(now.getUTCDate()).padStart(2, "0");
      if (d.currentDay === dayKey && (d.sentToday || 0) >= 95) {
        throw new functions.https.HttpsError("unavailable", "Quota du jour atteint.");
      }
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
    }

    const link = await getAuth().generateEmailVerificationLink(user.email, {
      url: SITE_URL + "/email-action.html?lang=" + lang,
      handleCodeInApp: true,
    });
    const code = new URL(link).searchParams.get("oobCode");
    if (!code) {
      throw new functions.https.HttpsError("internal", "Lien de confirmation indisponible.");
    }
    const actionUrl = SITE_URL + "/email-action.html?mode=verifyEmail&oobCode=" +
      encodeURIComponent(code) + "&lang=" + lang;

    await ref.set({ at: Date.now() });
    const isAr = lang === "ar";
    const subject = isAr ? "تأكيد عنوان بريدك الإلكتروني — AppDz Exchange" : "Confirmez votre adresse e-mail — AppDz Exchange";
    const title = isAr ? "تأكيد عنوان بريدك الإلكتروني" : "Confirmez votre adresse e-mail";
    const message = isAr
      ? "شكراً لتسجيلك في AppDz Exchange. اضغط على الزر أدناه لتأكيد عنوان بريدك الإلكتروني وتفعيل حسابك. إذا لم تقم بإنشاء هذا الحساب فتجاهل هذه الرسالة."
      : "Merci de votre inscription sur AppDz Exchange. Cliquez sur le bouton ci-dessous pour confirmer votre adresse e-mail et activer votre compte. Si vous n'êtes pas à l'origine de cette inscription, ignorez ce message.";
    const btn = isAr ? "تأكيد بريدي الإلكتروني" : "Confirmer mon e-mail";

    const result = await getResend().emails.send({
      from: SENDER,
      to: user.email,
      subject: subject,
      html: renderEmailHtml(lang, title, message, actionUrl, btn),
    });
    if (result && result.error) {
      console.error("sendVerificationEmail error:", result.error);
      throw new functions.https.HttpsError("internal", "Envoi impossible.");
    }
    await incrementResendCounter();
    return { ok: true, email: user.email };
  });

// Textes bilingues pour chaque changement de statut de transfert.
// {nom} est remplace par le prenom/nom de l'utilisateur.
const TRANSFER_NOTICES = {
  approuvee: {
    fr: { subject: "Votre demande de transfert est acceptée ✅", title: "Demande acceptée",
      msg: "Bonjour {nom}, votre demande de transfert a été acceptée. Vous pouvez maintenant effectuer le virement et envoyer votre preuve depuis votre espace personnel." },
    ar: { subject: "تمت الموافقة على طلب التحويل ✅", title: "تمت الموافقة على الطلب",
      msg: "مرحباً {nom}، تمت الموافقة على طلب التحويل الخاص بك. يمكنك الآن إجراء التحويل وإرسال الإثبات من مساحتك الشخصية." }
  },
  terminee: {
    fr: { subject: "Votre transfert est terminé 🏁", title: "Transfert terminé",
      msg: "Bonjour {nom}, votre transfert a été finalisé. Connectez-vous à votre espace personnel pour consulter la preuve de paiement." },
    ar: { subject: "تم إنهاء تحويلك 🏁", title: "تم إنهاء التحويل",
      msg: "مرحباً {nom}، تم إنهاء عملية التحويل الخاصة بك. يرجى الدخول إلى مساحتك الشخصية للاطلاع على إثبات الدفع." }
  },
  rejetee: {
    fr: { subject: "Votre transfert a été rejeté ❌", title: "Transfert rejeté",
      msg: "Bonjour {nom}, votre demande de transfert a été rejetée. Connectez-vous à votre espace personnel pour connaître le motif." },
    ar: { subject: "تم رفض تحويلك ❌", title: "تم رفض التحويل",
      msg: "مرحباً {nom}، تم رفض طلب التحويل الخاص بك. يرجى الدخول إلى مساحتك الشخصية لمعرفة السبب." }
  },
  manque_info: {
    fr: { subject: "Information manquante sur votre transfert ⚠️", title: "Information manquante",
      msg: "Bonjour {nom}, il manque une information pour traiter votre transfert. Connectez-vous à votre espace personnel pour voir ce qui est demandé." },
    ar: { subject: "معلومات ناقصة بخصوص تحويلك ⚠️", title: "معلومات ناقصة",
      msg: "مرحباً {nom}، هناك معلومة ناقصة لمعالجة تحويلك. يرجى الدخول إلى مساحتك الشخصية لمعرفة المطلوب." }
  },
  annulee: {
    fr: { subject: "Votre transfert a été annulé 🚫", title: "Transfert annulé",
      msg: "Bonjour {nom}, votre transfert a été annulé. Connectez-vous à votre espace personnel pour plus de détails." },
    ar: { subject: "تم إلغاء تحويلك 🚫", title: "تم إلغاء التحويل",
      msg: "مرحباً {nom}، تم إلغاء تحويلك. يرجى الدخول إلى مساحتك الشخصية لمزيد من التفاصيل." }
  },
};

// Se declenche a chaque mise a jour d'un document transferts/{txId}.
// N'envoie un email que si le champ "statut" a reellement change et que
// le nouveau statut fait partie de la liste ci-dessus.
exports.onTransferStatusChanged = onDocumentUpdated(
  { region: "europe-west1", document: "transferts/{txId}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (!before || !after) return;
    if (before.statut === after.statut) return;
    // Annulation faite par le client lui-meme : inutile de lui renvoyer un email
    if (after.statut === "annulee" && after.annuleePar === "client") return;

    // a_valider -> en_attente = l'admin vient d'autoriser la demande
    const noticeKey = (before.statut === "a_valider" && after.statut === "en_attente")
      ? "approuvee" : after.statut;
    const notice = TRANSFER_NOTICES[noticeKey];
    if (!notice) return;

    let lang = "fr";
    try {
      if (after.userId) {
        const uSnap = await getFirestore().collection("users").doc(after.userId).get();
        if (uSnap.exists && uSnap.data().lang) lang = uSnap.data().lang;
      }
    } catch (e) {
      console.error("lookup lang error:", e);
    }

    const t = notice[lang] || notice.fr;
    const nom = escapeHtml(after.nomUser || after.nom || "");
    const to = after.email || "";
    await sendUserNotification(
      to, lang, t.subject, t.title, t.msg.replace("{nom}", nom)
    );
  }
);

// Se declenche a chaque nouveau message dans tickets/{ticketId}/messages.
// N'envoie un email que lorsque c'est l'ADMIN qui repond (from === 'admin'),
// pour ne pas notifier l'utilisateur de ses propres messages.
exports.onTicketAdminReply = onDocumentCreated(
  { region: "europe-west1", timeoutSeconds: 120, document: "tickets/{ticketId}/messages/{msgId}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const msg = event.data.data();
    if (!msg || msg.from !== "admin") return;

    const ticket = await chatMailTicket(event, "admin", "readByUser", "lastUserMailAt");
    if (!ticket) return;

    let lang = "fr";
    try {
      if (ticket.userId) {
        const uSnap = await getFirestore().collection("users").doc(ticket.userId).get();
        if (uSnap.exists && uSnap.data().lang) lang = uSnap.data().lang;
      }
    } catch (e) {
      console.error("lookup lang error:", e);
    }

    const nom = escapeHtml(ticket.nom || "");
    const objet = escapeHtml(ticket.objet || "");
    const to = ticket.email || "";
    const texts = {
      fr: { subject: "Nouvelle réponse à votre ticket 💬", title: "Nouvelle réponse",
        msg: "Bonjour " + nom + ", vous avez reçu une nouvelle réponse concernant votre ticket « " + objet + " ». Connectez-vous à votre espace personnel pour la lire." },
      ar: { subject: "رد جديد على تذكرتك 💬", title: "رد جديد",
        msg: "مرحباً " + nom + "، وصلك رد جديد بخصوص تذكرتك « " + objet + " ». يرجى الدخول إلى مساحتك الشخصية لقراءته." }
    };
    const t = texts[lang] || texts.fr;
    await sendUserNotification(to, lang, t.subject, t.title, t.msg);
  }
);

/* 
 * Notifications email a l'ADMIN (nouvelle inscription, nouvelle demande de
 * transfert, nouveau message dans un ticket), via Resend. Remplace les
 * notifications EmailJS front-end equivalentes (front-end retire cote
 * auth.html / app.html).
 *  */

function renderAdminEmailHtml(title, message) {
  return (
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;' +
    'background:#f4f6fb;padding:24px;border-radius:12px;">' +
      '<div style="background:#ffffff;border-radius:10px;padding:24px;' +
      'box-shadow:0 2px 8px rgba(0,0,0,0.06);">' +
        '<h2 style="margin:0 0 12px;color:#1a2b4c;font-size:20px;">' + escapeHtml(title) + "</h2>" +
        '<p style="margin:0 0 20px;color:#3a4356;font-size:14px;line-height:1.7;white-space:pre-line;">' + escapeHtml(message) + "</p>" +
        '<a href="' + SITE_URL + '/admin.html" target="_blank" style="display:inline-block;' +
        "background:#1a56db;color:#ffffff;text-decoration:none;padding:12px 24px;" +
        'border-radius:8px;font-size:15px;font-weight:bold;">Ouvrir l\'espace admin</a>' +
      "</div>" +
    "</div>"
  );
}

async function sendAdminNotification(subject, title, message) {
  try {
    const result = await getResend().emails.send({
      from: SENDER,
      to: ADMIN_EMAIL,
      subject: subject,
      html: renderAdminEmailHtml(title, message)
    });
    if (result && result.error) {
      console.error("sendAdminNotification error:", result.error);
    } else {
      await incrementResendCounter();
    }
  } catch (e) {
    console.error("sendAdminNotification error:", e);
  }
}

// Notifie l'ADMIN qu'un nouvel utilisateur vient de s'inscrire.
exports.onNewUserRegistered = onDocumentCreated(
  { region: "europe-west1", document: "users/{uid}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const u = event.data.data();
    if (!u) return;
    const details =
      "Nom : " + (u.nom || "") + "\n" +
      "Email : " + (u.email || "") + "\n" +
      "Email Paysera : " + (u.emailPaysera || "") + "\n" +
      "CCP : " + (u.ccp || "");
    await sendAdminNotification(" Nouvelle inscription", "Nouvelle inscription", details);
  }
);

// Notifie l'ADMIN d'une nouvelle demande de transfert.
exports.onNewTransferRequest = onDocumentCreated(
  { region: "europe-west1", document: "transferts/{txId}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const tx = event.data.data();
    if (!tx) return;
    const details =
      "Nom : " + (tx.nomUser || "") + "\n" +
      "Email : " + (tx.email || "") + "\n" +
      "CCP : " + (tx.ccpUser || "") + "\n" +
      "Email Paysera : " + (tx.emailPaysera || "") + "\n" +
      "Montant : " + (tx.montantEur || "") + " EUR (" + (tx.montantDzd || "") + " DZD, taux " + (tx.taux || "") + ")";
    await sendAdminNotification("Nouvelle demande de transfert à valider", "Nouvelle demande à valider", details);
  }
);

// Notifie l'ADMIN d'un nouveau message utilisateur dans un ticket
// (nouveau ticket ou reponse a un ticket existant).
exports.onTicketUserMessage = onDocumentCreated(
  { region: "europe-west1", timeoutSeconds: 120, document: "tickets/{ticketId}/messages/{msgId}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const msg = event.data.data();
    if (!msg || msg.from !== "user") return;

    const ticket = await chatMailTicket(event, "user", "readByAdmin", "lastAdminMailAt");
    if (!ticket) return;

    const details =
      "De : " + (ticket.nom || "") + "\n" +
      "Email : " + (ticket.email || "") + "\n" +
      (ticket.objet ? "Objet : " + ticket.objet + "\n" : "") +
      "Message : " + (msg.text || (msg.fileName ? "(fichier joint : " + msg.fileName + ")" : ""));

    await sendAdminNotification(" Nouveau message ticket support", "Nouveau message ticket", details);
  }
);

// Permet a l'admin de corriger manuellement le compteur Resend (jour/mois)
// apres avoir verifie le vrai total sur resend.com/dashboard/emails.
exports.setResendUsage = functions.https.onCall(async (data, context) => {
  if (!context.auth || context.auth.token.email !== ADMIN_EMAIL) {
    throw new functions.https.HttpsError("permission-denied", "Reserve a l'administrateur.");
  }
  var now = new Date();
  var monthKey = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
  var dayKey = monthKey + "-" + String(now.getUTCDate()).padStart(2, "0");
  var update = { lastUpdated: now };
  var sentToday = Number(data && data.sentToday);
  var sentThisMonth = Number(data && data.sentThisMonth);
  if (!isNaN(sentToday)) { update.sentToday = sentToday; update.currentDay = dayKey; }
  if (!isNaN(sentThisMonth)) { update.sentThisMonth = sentThisMonth; update.currentMonth = monthKey; }
  await getFirestore().collection("config").doc("resendUsage").set(update, { merge: true });
  return { ok: true };
});
