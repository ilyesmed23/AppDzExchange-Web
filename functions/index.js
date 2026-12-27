const functions = require("firebase-functions/v1");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { Resend } = require("resend");
const { defineSecret } = require("firebase-functions/params");
const { onDocumentUpdated, onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");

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

  // Le compte d'abord : si ca echoue, la fiche reste visible dans l'admin et on peut recommencer
  await getAuth().deleteUser(uid).catch((e) => { if (e.code !== "auth/user-not-found") throw e; });
  await getFirestore().collection("users").doc(uid).delete();
  return { ok: true };
});

// Comptes de connexion qui n'ont pas de fiche client : invisibles dans la liste, mais leur e-mail reste pris
exports.comptesSansFiche = functions.https.onCall(async (data, context) => {
  if (!context.auth || context.auth.token.email !== ADMIN_EMAIL) {
    throw new functions.https.HttpsError("permission-denied", "Reserve a l'administrateur.");
  }
  const fiches = new Set((await getFirestore().collection("users").select().get()).docs.map((d) => d.id));
  const list = [];
  let page;
  do {
    const r = await getAuth().listUsers(1000, page);
    r.users.forEach((u) => {
      if (!fiches.has(u.uid) && u.email !== ADMIN_EMAIL) list.push({ id: u.uid, email: u.email || "", cree: Date.parse(u.metadata.creationTime) || 0, vu: Date.parse(u.metadata.lastSignInTime) || 0 });
    });
    page = r.pageToken;
  } while (page);
  return { list: list.sort((a, b) => b.cree - a.cree).slice(0, 200) };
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

// Modele unique de tous les emails, aux couleurs du site (memes couleurs que src/index.css).
// Tableaux + styles dans les balises : seule facon d'avoir le meme rendu dans Gmail, Outlook, iPhone...
// Pour les clients, le detail (montant, motif, message) n'est jamais dans l'email : il est dans leur espace.
// title, html, note et rows doivent deja etre proteges avec escapeHtml.
const MAIL_TONE = { sun: "#ffc93c", ok: "#4be3a4", bad: "#ff8f6b" };
function mailLayout({ lang, tone, tag, title, html, rows, btnUrl, btnText, note, footer }) {
  const ar = lang === "ar";
  const dir = ar ? "rtl" : "ltr";
  const side = ar ? "right" : "left";
  const font = "font-family:'Readex Pro','Segoe UI',Tahoma,Arial,sans-serif;";
  const color = MAIL_TONE[tone] || MAIL_TONE.sun;
  const table = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';
  const lines = (rows || []).filter((r) => r[1]).map((r, i) =>
    '<tr><td style="' + font + "padding:12px 0;" + (i ? "border-top:1px solid #1c2d5e;" : "") + 'font-size:14px;line-height:1.5;color:#a9b7dc;text-align:' + side + ';">' + r[0] +
    '<br><span style="font-size:16px;font-weight:bold;color:#f4f7ff;word-break:break-word;">' + r[1] + "</span></td></tr>").join("");
  return '<!DOCTYPE html><html lang="' + (ar ? "ar" : "fr") + '" dir="' + dir + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>' + title + "</title></head>" +
    '<body style="margin:0;padding:0;background:#070d1f;" bgcolor="#070d1f">' +
    table + ' bgcolor="#070d1f" style="background:#070d1f;"><tr><td align="center" style="padding:28px 14px;">' +
    table + ' dir="' + dir + '" style="max-width:520px;">' +
      // Logo
      '<tr><td align="' + side + '" style="padding:0 6px 20px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" dir="ltr"><tr>' +
        '<td><img src="' + SITE_URL + '/logo-mail.png" width="44" height="44" alt="" style="display:block;border:0;"></td>' +
        '<td style="' + font + 'padding-left:10px;font-size:20px;font-weight:bold;color:#f4f7ff;">AppDz Exchange</td></tr></table></td></tr>' +
      // Titre
      '<tr><td bgcolor="#2b4eea" style="background:#2b4eea;border-radius:28px 28px 0 0;padding:28px 26px;text-align:' + side + ';">' +
        '<span style="' + font + "display:inline-block;background:" + color + ';color:#070d1f;border-radius:20px;padding:6px 14px;font-size:13px;font-weight:bold;">' + tag + "</span>" +
        '<h1 style="' + font + 'margin:16px 0 0;font-size:27px;line-height:1.3;font-weight:bold;color:#ffffff;">' + title + "</h1></td></tr>" +
      // Texte, details, bouton
      '<tr><td bgcolor="#0d1733" style="background:#0d1733;border-radius:0 0 28px 28px;padding:26px;text-align:' + side + ';">' +
        (html ? '<p style="' + font + 'margin:0 0 22px;font-size:16px;line-height:1.7;color:#dfe6fb;">' + html + "</p>" : "") +
        (lines ? table + ' bgcolor="#132046" style="background:#132046;border-radius:20px;margin:0 0 22px;"><tr><td style="padding:6px 20px;">' + table + ">" + lines + "</table></td></tr></table>" : "") +
        table + '><tr><td align="center" bgcolor="#ffc93c" style="background:#ffc93c;border-radius:30px;">' +
          '<a href="' + escapeHtml(btnUrl) + '" target="_blank" style="' + font + 'display:block;padding:17px 20px;font-size:17px;font-weight:bold;color:#070d1f;text-decoration:none;border-radius:30px;">' + btnText + "</a></td></tr></table>" +
        (note ? '<p style="' + font + 'margin:20px 0 0;font-size:14px;line-height:1.6;color:#a9b7dc;">' + note + "</p>" : "") + "</td></tr>" +
      '<tr><td style="' + font + 'padding:20px 10px 0;font-size:13px;line-height:1.7;color:#a9b7dc;text-align:center;">' + footer + "</td></tr>" +
    "</table></td></tr></table></body></html>";
}
const MAIL_LINK = 'style="color:#ffc93c;text-decoration:underline;"';

// Email a un client. o : { tone, tag, btnUrl, btnText, note, extraFooter }
function renderEmailHtml(lang, title, message, o) {
  const ar = lang === "ar";
  o = o || {};
  return mailLayout({
    lang, title, html: message, tone: o.tone, tag: o.tag || (ar ? "رسالة" : "Message"),
    btnUrl: o.btnUrl || SITE_URL + "/app.html", btnText: o.btnText || (ar ? "فتح مساحتي" : "Ouvrir mon espace"), note: o.note,
    footer: (ar ? "رسالة آلية، الرجاء عدم الرد عليها." : "Message automatique, merci de ne pas y répondre.") +
      '<br><a href="' + SITE_URL + '" ' + MAIL_LINK + ">appdzexchange.com</a>" + (o.extraFooter || ""),
  });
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

async function sendUserNotification(to, lang, subject, title, message, o) {
  if (!to) return;
  try {
    const result = await getResend().emails.send({
      from: SENDER,
      to: to,
      subject: subject,
      html: renderEmailHtml(lang, title, message, o)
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
    const title = isAr ? "أكّد بريدك الإلكتروني" : "Confirmez votre e-mail";
    const message = isAr
      ? "شكراً لتسجيلك في AppDz Exchange. اضغط على الزر لتأكيد عنوانك وبدء تحويلاتك."
      : "Merci de votre inscription sur AppDz Exchange. Appuyez sur le bouton pour confirmer votre adresse et commencer à échanger.";

    const result = await getResend().emails.send({
      from: SENDER,
      to: user.email,
      subject: subject,
      html: renderEmailHtml(lang, title, message, {
        tag: isAr ? "مرحباً بك" : "Bienvenue", btnUrl: actionUrl, btnText: isAr ? "تأكيد بريدي" : "Confirmer mon e-mail",
        note: isAr ? "لم تنشئ هذا الحساب؟ تجاهل هذه الرسالة." : "Vous n’avez pas créé ce compte ? Ignorez ce message.",
      }),
    });
    if (result && result.error) {
      console.error("sendVerificationEmail error:", result.error);
      throw new functions.https.HttpsError("internal", "Envoi impossible.");
    }
    await incrementResendCounter();
    return { ok: true, email: user.email };
  });

// Mot de passe oublie. Appelable sans compte, donc : on ne dit jamais si l'adresse existe,
// 1 email par minute et 5 par jour pour un compte, 30 par jour en tout. Au-dela, le site
// utilise l'envoi de Google (src/fb.ts), qui ne consomme pas le forfait Resend.
const RESET_ACCOUNT_DAILY = 5;
const RESET_DAILY = 30;
exports.sendResetEmail = functions
  .runWith({ secrets: [RESEND_API_KEY] })
  .https.onCall(async (data) => {
    const email = data && typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
    const lang = data && data.lang === "ar" ? "ar" : "fr";
    if (!email || email.length > 200 || !email.includes("@")) throw new functions.https.HttpsError("invalid-argument", "Adresse invalide.");
    const db = getFirestore();
    const day = new Date().toISOString().slice(0, 10);
    const all = db.collection("verifMail").doc("_reset");
    const [a, q] = await Promise.all([all.get(), db.collection("config").doc("resendUsage").get()]);
    const full = (x) => x.exists && x.data().day === day && x.data().n >= RESET_DAILY;
    if (full(a) || (q.exists && q.data().currentDay === day && (q.data().sentToday || 0) >= 95)) {
      throw new functions.https.HttpsError("unavailable", "Limite du jour atteinte.");
    }
    const user = await getAuth().getUserByEmail(email).catch(() => null);
    if (!user || user.disabled) return { ok: true };
    const mine = db.collection("verifMail").doc("reset_" + user.uid);
    const go = await db.runTransaction(async (tr) => {
      const [x, y] = [await tr.get(mine), await tr.get(all)];
      const n = x.exists && x.data().day === day ? x.data().n : 0;
      if (full(y) || n >= RESET_ACCOUNT_DAILY || (x.exists && Date.now() - x.data().at < VERIF_COOLDOWN_MS)) return false;
      tr.set(mine, { at: Date.now(), day: day, n: n + 1 });
      tr.set(all, { day: day, n: (y.exists && y.data().day === day ? y.data().n : 0) + 1 });
      return true;
    });
    if (!go) return { ok: true };
    const link = await getAuth().generatePasswordResetLink(user.email, { url: SITE_URL + "/email-action.html?lang=" + lang, handleCodeInApp: true });
    const code = new URL(link).searchParams.get("oobCode");
    const ar = lang === "ar";
    const result = await getResend().emails.send({
      from: SENDER, to: user.email,
      subject: ar ? "كلمة مرور جديدة — AppDz Exchange" : "Nouveau mot de passe — AppDz Exchange",
      html: renderEmailHtml(lang, ar ? "اختر كلمة مرور جديدة" : "Choisissez un nouveau mot de passe",
        ar ? "طلبت تغيير كلمة مرورك. اضغط على الزر لاختيار كلمة جديدة." : "Vous avez demandé à changer votre mot de passe. Appuyez sur le bouton pour en choisir un nouveau.", {
          tag: ar ? "كلمة المرور" : "Mot de passe", btnText: ar ? "اختيار كلمة المرور" : "Choisir mon mot de passe",
          btnUrl: SITE_URL + "/email-action.html?mode=resetPassword&oobCode=" + encodeURIComponent(code) + "&lang=" + lang,
          note: ar ? "الرابط صالح لمدة ساعة. لم تطلب ذلك؟ تجاهل هذه الرسالة، كلمة مرورك لم تتغير." : "Ce lien est valable une heure. Ce n’était pas vous ? Ignorez ce message, votre mot de passe ne change pas.",
        }),
    }).catch((e) => ({ error: e }));
    if (result && result.error) {
      console.error("sendResetEmail error:", result.error);
      throw new functions.https.HttpsError("unavailable", "Envoi impossible.");
    }
    await incrementResendCounter();
    return { ok: true };
  });

// Textes bilingues pour chaque changement de statut de transfert.
// {nom} est remplace par le prenom/nom de l'utilisateur.
const TRANSFER_NOTICES = {
  approuvee: {
    tone: "sun",
    fr: { subject: "Demande acceptée : vous pouvez payer", tag: "À vous de payer", title: "Votre demande est acceptée", btn: "Payer maintenant",
      msg: "Bonjour {nom},<br>faites votre virement BaridiMob, puis envoyez la capture depuis votre espace. Le CCP et le montant exact y sont affichés." },
    ar: { subject: "تم قبول طلبك: يمكنك الدفع", tag: "حان دورك للدفع", title: "تم قبول طلبك", btn: "الدفع الآن",
      msg: "مرحباً {nom}،<br>قم بالتحويل عبر بريدي موب ثم أرسل صورة الوصل من مساحتك. ستجد هناك رقم CCP والمبلغ الدقيق." }
  },
  terminee: {
    tone: "ok",
    fr: { subject: "Vos euros sont envoyés", tag: "Terminé", title: "Vos euros sont envoyés", btn: "Voir ma preuve",
      msg: "Bonjour {nom},<br>votre échange est terminé. La preuve de paiement est dans votre espace. Merci de votre confiance." },
    ar: { subject: "تم إرسال اليورو", tag: "مكتمل", title: "تم إرسال اليورو إليك", btn: "عرض إثبات الدفع",
      msg: "مرحباً {nom}،<br>اكتمل تحويلك. إثبات الدفع موجود في مساحتك. شكراً لثقتك." }
  },
  rejetee: {
    tone: "bad",
    fr: { subject: "Votre demande est refusée", tag: "Refusée", title: "Votre demande est refusée", btn: "Voir le motif",
      msg: "Bonjour {nom},<br>nous n’avons pas pu accepter votre demande. Le motif est dans votre espace." },
    ar: { subject: "تم رفض طلبك", tag: "مرفوض", title: "تم رفض طلبك", btn: "معرفة السبب",
      msg: "مرحباً {nom}،<br>لم نتمكن من قبول طلبك. ستجد السبب في مساحتك." }
  },
  manque_info: {
    tone: "sun",
    fr: { subject: "Il manque une information pour votre échange", tag: "Action demandée", title: "Il manque une information", btn: "Voir la demande",
      msg: "Bonjour {nom},<br>il nous manque une information pour continuer votre échange. Ouvrez votre espace pour voir laquelle." },
    ar: { subject: "معلومة ناقصة بخصوص تحويلك", tag: "مطلوب منك", title: "هناك معلومة ناقصة", btn: "عرض المطلوب",
      msg: "مرحباً {nom}،<br>تنقصنا معلومة لإكمال تحويلك. افتح مساحتك لمعرفة المطلوب." }
  },
  annulee: {
    tone: "bad",
    fr: { subject: "Votre échange est annulé", tag: "Annulé", title: "Votre échange est annulé", btn: "Ouvrir mon espace",
      msg: "Bonjour {nom},<br>votre échange a été annulé. Les détails sont dans votre espace." },
    ar: { subject: "تم إلغاء تحويلك", tag: "ملغى", title: "تم إلغاء تحويلك", btn: "فتح مساحتي",
      msg: "مرحباً {nom}،<br>تم إلغاء تحويلك. ستجد التفاصيل في مساحتك." }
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
      to, lang, t.subject, t.title, t.msg.replace(/ ?\{nom\}/, () => nom ? " " + nom : ""), { tone: notice.tone, tag: t.tag, btnText: t.btn }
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
    const about = objet ? " « " + objet + " »" : "";
    const hi = nom ? " " + nom : "";
    const texts = {
      fr: { subject: "Nous avons répondu à votre message", title: "Nous vous avons répondu", tag: "Support", btn: "Lire la réponse",
        msg: "Bonjour" + hi + ",<br>vous avez une nouvelle réponse dans votre conversation" + about + "." },
      ar: { subject: "لقد أجبنا على رسالتك", title: "لقد أجبناك", tag: "الدعم", btn: "قراءة الرد",
        msg: "مرحباً" + hi + "،<br>لديك رد جديد في محادثتك" + about + "." }
    };
    const t = texts[lang] || texts.fr;
    await sendUserNotification(to, lang, t.subject, t.title, t.msg, { tag: t.tag, btnText: t.btn });
  }
);

/* 
 * Notifications email a l'ADMIN (nouvelle inscription, nouvelle demande de
 * transfert, nouveau message dans un ticket), via Resend. Remplace les
 * notifications EmailJS front-end equivalentes (front-end retire cote
 * auth.html / app.html).
 *  */

// m : { tag, title, rows, tab (onglet de l'admin), btn }
function renderAdminEmailHtml(m) {
  return mailLayout({
    lang: "fr", tag: m.tag, title: escapeHtml(m.title), tone: m.tone,
    rows: m.rows.map((r) => [r[0], escapeHtml(r[1]).replace(/\r?\n/g, "<br>")]),
    btnUrl: SITE_URL + "/admin.html#" + m.tab, btnText: m.btn, footer: "E-mail réservé à l’administrateur.",
  });
}

async function sendAdminNotification(subject, m) {
  try {
    const result = await getResend().emails.send({
      from: SENDER,
      to: ADMIN_EMAIL,
      subject: subject,
      html: renderAdminEmailHtml(m)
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

// Un sujet d'email tient sur une ligne
const oneLine = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);

// Notifie l'ADMIN qu'un nouvel utilisateur vient de s'inscrire.
exports.onNewUserRegistered = onDocumentCreated(
  { region: "europe-west1", document: "users/{uid}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const u = event.data.data();
    if (!u) return;
    await sendAdminNotification("Nouvelle inscription" + (u.nom ? " : " + oneLine(u.nom) : ""), {
      tag: "Inscription", title: "Nouveau client", tone: "ok", tab: "users", btn: "Voir mes clients",
      rows: [["Nom", u.nom], ["E-mail", u.email], ["Paysera", u.emailPaysera], ["CCP", u.ccp]],
    });
  }
);

// Notifie l'ADMIN d'une nouvelle demande de transfert.
exports.onNewTransferRequest = onDocumentCreated(
  { region: "europe-west1", document: "transferts/{txId}", secrets: [RESEND_API_KEY] },
  async (event) => {
    const tx = event.data.data();
    if (!tx) return;
    const eur = String(tx.montantEur || "").replace(".", ",") + " €";
    const dzd = String(tx.montantDzd || "").replace(/\B(?=(\d{3})+$)/g, "\u00a0") + " DZD";
    await sendAdminNotification("Demande à valider : " + eur + (tx.nomUser ? ", " + oneLine(tx.nomUser) : ""), {
      tag: "À valider", title: "Nouvelle demande de " + eur, tab: "home", btn: "Valider la demande",
      rows: [["Le client paie", dzd], ["Il reçoit", eur], ["Taux", tx.taux && "1 € = " + String(tx.taux).replace(".", ",") + " DZD"],
        ["Code promo", tx.promo && tx.promo + " (−" + tx.remise + " DZD)"], ["Nom", tx.nomUser], ["E-mail", tx.email], ["Paysera", tx.emailPaysera], ["CCP", tx.ccpUser]],
    });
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

    await sendAdminNotification("Nouveau message" + (ticket.nom ? " de " + oneLine(ticket.nom) : ""), {
      tag: "Message", title: "Nouveau message client", tab: "msgs", btn: "Répondre",
      rows: [["De", ticket.nom], ["E-mail", ticket.email], ["Objet", ticket.objet], ["Message", msg.text || (msg.fileName ? "Fichier joint : " + msg.fileName : "Fichier joint")]],
    });
  }
);

/* ──────────────────────────────────────────────────────────────────────
 * Notifications de l'admin aux clients (page "Notifications" de l'admin).
 * L'admin cree envois/{id} ; ici on ecrit l'alerte dans l'espace des clients
 * et on envoie les emails un par un.
 * - Au plus ENVOI_DAILY emails au total ce jour-la : le reste de la limite Resend
 *   (100/jour) est garde pour les confirmations et les echanges.
 * - Ce qui n'est pas parti reste dans "reste" et repart tout seul (toutes les heures).
 * - Pas d'email aux clients bloques, non confirmes, ou qui n'en veulent plus.
 * ────────────────────────────────────────────────────────────────────── */
const ENVOI_DAILY = 70;
const ENVOI_MONTHLY = 2800;
const ENVOI_GAP_MS = 600; // Resend limite le nombre d'envois par seconde
const ENVOI_LEASE_MS = 6 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// '' = on peut envoyer, sinon la limite atteinte ("jour" ou "mois")
async function envoiQuota() {
  const snap = await getFirestore().collection("config").doc("resendUsage").get();
  const d = snap.exists ? snap.data() : {};
  const day = new Date().toISOString().slice(0, 10);
  if (d.currentMonth === day.slice(0, 7) && (d.sentThisMonth || 0) >= ENVOI_MONTHLY) return "mois";
  if (d.currentDay === day && (d.sentToday || 0) >= ENVOI_DAILY) return "jour";
  return "";
}
const envoiText = (e, lang) => (lang === "ar" && e.texteAr)
  ? { lang: "ar", title: e.titreAr || e.titre, text: e.texteAr }
  : { lang: "fr", title: e.titre, text: e.texte };

// Premiere etape : trouve les clients, ecrit l'alerte sur leur espace, prepare la liste d'emails
async function envoiPrepare(ref, e) {
  const db = getFirestore();
  let users;
  if (e.tous === true) users = (await db.collection("users").get()).docs;
  else {
    users = [];
    const ids = [...new Set(e.uids || [])];
    for (let i = 0; i < ids.length; i += 100) {
      users.push(...await db.getAll(...ids.slice(i, i + 100).map((id) => db.collection("users").doc(id))));
    }
  }
  users = users.filter((u) => u.exists && u.data().blocked !== true);
  let site = 0;
  if (e.site === true) {
    const at = millis(e.createdAt) || Date.now();
    for (let i = 0; i < users.length; i += 20) {
      await Promise.all(users.slice(i, i + 20).map((u) => db.runTransaction(async (tr) => {
        const s = await tr.get(u.ref);
        if (!s.exists) return;
        const list = s.data().personalNotifications || [];
        if (list.some((n) => n.id === ref.id)) return; // deja ecrite
        const t = envoiText(e, s.data().lang);
        tr.update(u.ref, { personalNotifications: [{ id: ref.id, title: t.title, message: t.text, type: "envoi", createdAt: at }, ...list].slice(0, 50) });
      })));
    }
    site = users.length;
  }
  const reste = [];
  let sansMail = 0;
  if (e.mail === true) {
    for (let i = 0; i < users.length; i += 100) {
      const part = users.slice(i, i + 100);
      const found = await getAuth().getUsers(part.map((u) => ({ uid: u.id })));
      const good = new Set(found.users.filter((a) => a.email && a.emailVerified && !a.disabled).map((a) => a.uid));
      part.forEach((u) => { if (good.has(u.id) && u.data().mailInfo !== false) reste.push(u.id); else sansMail++; });
    }
  }
  const up = { statut: reste.length ? "en_cours" : "termine", nbSite: site, nbMail: reste.length, sansMail: sansMail, envoyes: 0, echecs: 0, reste: reste };
  // Si l'admin a arrete entre-temps, on ne relance pas
  return db.runTransaction(async (tr) => {
    const s = await tr.get(ref);
    if (!s.exists || s.data().statut !== "nouveau") return false;
    tr.update(ref, up);
    return true;
  });
}

async function envoiProcess(ref) {
  const db = getFirestore();
  // Un seul programme a la fois par envoi
  const mine = await db.runTransaction(async (tr) => {
    const s = await tr.get(ref);
    if (!s.exists || !["nouveau", "en_cours"].includes(s.data().statut) || (s.data().verrou || 0) > Date.now()) return false;
    tr.update(ref, { verrou: Date.now() + ENVOI_LEASE_MS });
    return true;
  });
  if (!mine) return;
  const stopAt = Date.now() + 4 * 60 * 1000;
  let pause = "";
  let tries = 0;
  try {
    let snap = await ref.get();
    if (snap.data().statut === "nouveau" && !(await envoiPrepare(ref, snap.data()))) return;
    while (Date.now() < stopAt) {
      snap = await ref.get();
      if (!snap.exists || snap.data().statut !== "en_cours") return;
      const e = snap.data();
      const uid = (e.reste || [])[0];
      if (!uid) { await ref.update({ statut: "termine", finiAt: FieldValue.serverTimestamp() }); return; }
      pause = await envoiQuota();
      if (pause) return;
      const u = await db.collection("users").doc(uid).get();
      const a = u.exists ? await getAuth().getUser(uid).catch(() => null) : null;
      if (!a || !a.email || u.data().blocked === true || u.data().mailInfo === false) {
        await ref.update({ reste: FieldValue.arrayRemove(uid), sansMail: FieldValue.increment(1) });
        continue;
      }
      const t = envoiText(e, u.data().lang);
      const off = '<br><a href="' + SITE_URL + '/app.html?profil=1" ' + MAIL_LINK + ">" +
        (t.lang === "ar" ? "إيقاف هذه الرسائل من ملفي الشخصي" : "Ne plus recevoir ces e-mails (dans votre profil)") + "</a>";
      let error = null;
      try {
        // La cle evite un double envoi si le programme s'arrete juste apres l'envoi
        const r = await getResend().emails.send({
          from: SENDER, to: a.email, subject: String(t.title).replace(/\s+/g, " "),
          html: renderEmailHtml(t.lang, escapeHtml(t.title), escapeHtml(t.text).replace(/\r?\n/g, "<br>"), { extraFooter: off }),
        }, { idempotencyKey: "envoi-" + ref.id + "-" + uid });
        error = r && r.error;
      } catch (x) { error = { name: "exception", message: String(x && x.message) }; }
      if (error && /quota/.test(error.name || "")) { pause = /month/.test(error.name) ? "mois" : "jour"; return; }
      if (error) console.error("envoi error:", ref.id, error.name, error.message);
      // Adresse refusee : on la compte en echec. Autre panne : 3 essais, puis on reprendra dans l'heure.
      if (error && !/^(validation_error|invalid_)/.test(error.name || "")) {
        if (++tries >= 3) return;
        await sleep(2000);
        continue;
      }
      tries = 0;
      if (!error) await incrementResendCounter();
      await ref.update({ reste: FieldValue.arrayRemove(uid), [error ? "echecs" : "envoyes"]: FieldValue.increment(1) });
      await sleep(ENVOI_GAP_MS);
    }
  } finally {
    await ref.update({ verrou: 0, pause: pause }).catch(() => {});
  }
}

exports.onEnvoiCreated = onDocumentCreated(
  { region: "europe-west1", timeoutSeconds: 300, document: "envois/{id}", secrets: [RESEND_API_KEY] },
  async (event) => { if (event.data) await envoiProcess(event.data.ref); }
);

// Reprend ce qui reste (limite du jour atteinte, coupure...)
exports.continueEnvois = onSchedule(
  { region: "europe-west1", schedule: "every 60 minutes", timeoutSeconds: 300, secrets: [RESEND_API_KEY] },
  async () => {
    const s = await getFirestore().collection("envois").where("statut", "in", ["nouveau", "en_cours"]).get();
    const docs = s.docs.sort((a, b) => millis(a.data().createdAt) - millis(b.data().createdAt));
    if (docs.length) await envoiProcess(docs[0].ref); // le plus ancien d'abord, les autres suivent
  }
);

/* ──────────────────────────────────────────────────────────────────────
 * Parrainage. Reglages dans config/settings.parrainage (page "Parrainage" de l'admin).
 * - parrains/{code} -> uid du parrain
 * - parrainages/{uid du filleul} -> suivi : inscrit, recompense ou refuse
 * - La reduction du filleul est le code promo PARRAINAGE, verifie par firestore.rules.
 * - La recompense du parrain est un code promo a son nom, cree ici quand l'echange
 *   du filleul est termine. Jamais a l'inscription.
 * ────────────────────────────────────────────────────────────────────── */
const PARRAIN_PROMO = "PARRAINAGE";
const randomCode = (n) => Array.from(require("crypto").randomBytes(n), (x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
async function parrainCfg() {
  const s = await getFirestore().collection("config").doc("settings").get();
  const c = (s.exists && s.data().parrainage) || {};
  return c.actif === true ? c : null;
}
const prenom = (nom) => {
  const p = String(nom || "").trim().split(/\s+/).filter(Boolean);
  return (p[0] || "Client").slice(0, 20) + (p[1] ? " " + p[1][0].toUpperCase() + "." : "");
};

// Donne au client connecte son code de parrain (cree au premier appel)
exports.monCodeParrain = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "Connexion requise.");
  if (context.auth.token.email_verified !== true) throw new functions.https.HttpsError("failed-precondition", "E-mail non confirme.");
  if (!(await parrainCfg())) throw new functions.https.HttpsError("failed-precondition", "Parrainage ferme.");
  const db = getFirestore();
  const ref = db.collection("users").doc(context.auth.uid);
  for (let i = 0; i < 5; i++) {
    const code = await db.runTransaction(async (tr) => {
      const u = await tr.get(ref);
      if (!u.exists || u.data().blocked === true) throw new functions.https.HttpsError("permission-denied", "Compte refuse.");
      if (u.data().codeParrain) return u.data().codeParrain;
      const name = String(u.data().nom || "").normalize("NFD").toUpperCase().split(/\s+/)[0].replace(/[^A-Z]/g, "").slice(0, 8);
      const c = (name.length >= 2 ? name : "AMI") + randomCode(4);
      const r = db.collection("parrains").doc(c);
      if ((await tr.get(r)).exists) return "";
      tr.set(r, { uid: ref.id });
      tr.update(ref, { codeParrain: c });
      return c;
    });
    if (code) return { code: code };
  }
  throw new functions.https.HttpsError("internal", "Reessayez.");
});

// Inscription avec un code de parrain
exports.onParrainInscrit = onDocumentCreated(
  { region: "europe-west1", document: "users/{uid}" },
  async (event) => {
    const u = event.data && event.data.data();
    if (!u || typeof u.ref !== "string" || !/^[A-Z0-9]{4,12}$/.test(u.ref) || !(await parrainCfg())) return;
    const db = getFirestore();
    const uid = event.params.uid;
    const p = await db.collection("parrains").doc(u.ref).get();
    if (!p.exists || p.data().uid === uid) return;
    const parrain = await db.collection("users").doc(p.data().uid).get();
    if (!parrain.exists || parrain.data().blocked === true) return;
    await db.runTransaction(async (tr) => {
      const me = db.collection("users").doc(uid);
      const suivi = db.collection("parrainages").doc(uid);
      const [a, b] = [await tr.get(me), await tr.get(suivi)];
      if (!a.exists || b.exists) return;
      tr.update(me, { parrain: parrain.id });
      tr.set(suivi, { parrain: parrain.id, nomParrain: parrain.data().nom || "", filleul: prenom(a.data().nom), statut: "inscrit", createdAt: FieldValue.serverTimestamp() });
    });
  }
);

// '' = tout est bon, sinon la raison du refus
async function parrainRefus(tx, uid, parrain, cfg) {
  const db = getFirestore();
  const low = (v) => String(v || "").trim().toLowerCase();
  if (!parrain.exists || parrain.data().blocked === true) return "bloque";
  const p = parrain.data();
  if (tx.ccpUser && tx.ccpUser === p.ccp) return "meme_ccp";
  if (low(tx.emailPaysera) === low(p.emailPaysera)) return "meme_paysera";
  // Le Paysera ou le CCP a deja servi a un autre compte : ce n'est pas un nouveau client
  const q = [];
  for (const m of new Set([tx.emailPaysera, low(tx.emailPaysera)])) if (m) q.push(db.collection("transferts").where("emailPaysera", "==", m).get());
  if (tx.ccpUser) q.push(db.collection("transferts").where("ccpUser", "==", tx.ccpUser).get());
  for (const s of await Promise.all(q)) {
    if (s.docs.some((d) => d.data().userId !== uid && d.data().statut === "terminee")) return "deja_client";
  }
  const max = Number(cfg.maxMois) || 0;
  if (max) {
    const s = await db.collection("parrainages").where("parrain", "==", parrain.id).where("mois", "==", new Date().toISOString().slice(0, 7)).get();
    if (s.size >= max) return "limite";
  }
  return "";
}

exports.onParrainEchange = onDocumentUpdated(
  { region: "europe-west1", document: "transferts/{txId}" },
  async (event) => {
    const before = event.data.before.data();
    const tx = event.data.after.data();
    if (!before || !tx || before.statut === tx.statut || !tx.userId) return;
    const db = getFirestore();
    const txId = event.params.txId;
    const suivi = db.collection("parrainages").doc(tx.userId);

    // L'admin revient en arriere : la recompense est retiree si elle n'a pas servi
    if (before.statut === "terminee") {
      await db.runTransaction(async (tr) => {
        const s = await tr.get(suivi);
        if (!s.exists || s.data().statut !== "recompense" || s.data().tx !== txId) return;
        const r = db.collection("promos").doc(s.data().promo);
        const p = await tr.get(r);
        if (p.exists && p.data().uses > 0) return;
        if (p.exists) tr.delete(r);
        tr.update(suivi, { statut: "inscrit", tx: FieldValue.delete(), promo: FieldValue.delete(), mois: FieldValue.delete(), montant: FieldValue.delete() });
      });
      return;
    }
    if (tx.statut !== "terminee") return;

    // Ce compte Paysera n'est plus "nouveau" : la reduction filleul lui est fermee, meme avec un autre compte
    const mail = String(tx.emailPaysera || "").trim().toLowerCase();
    if (mail && !mail.includes("/")) {
      const promo = db.collection("promos").doc(PARRAIN_PROMO);
      await db.runTransaction(async (tr) => {
        const r = promo.collection("paysera").doc(mail);
        const [a, b] = [await tr.get(promo), await tr.get(r)];
        if (a.exists && !(b.exists && b.data().n >= 1)) tr.set(r, { n: 1, tx: txId });
      });
    }

    const s0 = await suivi.get();
    if (!s0.exists || s0.data().statut !== "inscrit") return;
    const cfg = await parrainCfg();
    if (!cfg || Number(tx.montantEur) < (Number(cfg.minEur) || 0)) return; // reste "inscrit"
    const parrain = await db.collection("users").doc(s0.data().parrain).get();
    let motif = await parrainRefus(tx, tx.userId, parrain, cfg);
    const account = motif ? null : await getAuth().getUser(parrain.id).catch(() => null);
    if (!motif && !(account && account.email)) motif = "bloque";
    const code = "MERCI" + randomCode(6);
    const end = new Date(Date.now() + (Number(cfg.jours) || 90) * 864e5);
    const montant = Number(cfg.parrain) || 0;
    await db.runTransaction(async (tr) => {
      const s = await tr.get(suivi);
      if (!s.exists || s.data().statut !== "inscrit") return;
      if (motif) { tr.update(suivi, { statut: "refuse", motif: motif, tx: txId, finAt: FieldValue.serverTimestamp() }); return; }
      const u = await tr.get(parrain.ref);
      tr.set(db.collection("promos").doc(code), {
        type: "dzd", val: montant, maxDzd: 0, minEur: Number(cfg.minEur) || 0, maxUses: 1, perClient: 1, perPay: 1, first: false,
        pour: account.email.toLowerCase(), actif: true, uses: 0, start: null, end: Timestamp.fromDate(end), at: FieldValue.serverTimestamp(), auto: "parrain",
      });
      tr.update(suivi, { statut: "recompense", tx: txId, promo: code, montant: montant, mois: new Date().toISOString().slice(0, 7), finAt: FieldValue.serverTimestamp() });
      const ar = u.data().lang === "ar";
      const jour = end.toISOString().slice(0, 10).split("-").reverse().join("/");
      const ami = s.data().filleul;
      tr.update(parrain.ref, { personalNotifications: [{
        id: "parrain-" + txId, type: "envoi", createdAt: Date.now(),
        title: ar ? "ربحت تخفيض " + montant + " DZD" : "Vous avez gagné " + montant + " DZD",
        message: ar
          ? "أكمل صديقك " + ami + " تحويله. تخفيضك ينتظرك في طلبك القادم، إلى غاية " + jour + "."
          : "Votre ami " + ami + " a terminé son échange. Votre réduction vous attend dans votre prochaine demande, jusqu’au " + jour + ".",
      }, ...(u.data().personalNotifications || [])].slice(0, 50) });
    });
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
