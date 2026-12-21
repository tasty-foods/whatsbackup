'use strict';
// The words the search understands on this PC, in the languages this archive
// is written in. They are what is left when the AI is off, resting or over
// budget: what kind of thing is asked for, which month, sent or received, and
// the small words that are not worth searching for.
//
// Everything here is compared after normalize(): lower case, accents and
// vowel points removed, punctuation turned into spaces. So "où" is "ou",
// "März" is "marz" and "פֿאַר" is "פאר".

const set = (text) => new Set(text.split(/\s+/).filter(Boolean));
// phrase -> value, from a table of { value: 'phrase, phrase, ...' }
const table = (rows) => {
  const out = new Map();
  for (const [value, list] of Object.entries(rows)) for (const phrase of list.split(',')) { const p = phrase.trim(); if (p) out.set(p, value); }
  return out;
};

const STOP = set(`
  a an the this that these those my me i we you he she it they them his her our your their its
  of in on at to for with from by about as is are was were be been am do does did have has had
  can could should would will shall may might must and or but if so than then there here
  what which who whom whose when where why how show find search look looking get give tell please want need
  say says said tell told mention mentioned wrote write zei zegt gezegd schreef geschreven dit sagt gesagt אמר אמרה כתב כתבה געזאגט געשריבן
  all any some anything everything something file files bestand bestanden fichier fichiers archivo archivos קובץ קבצים
  de het een dit dat deze die mijn ik wij jij je u hij zij ze hun ons onze jouw uw
  van op aan te voor met door over als zijn waren ben heb heeft hebben had kan kon zal zou mag moet
  en of maar dan er hier wat welke wie wanneer waar waarom hoe toon zoek vind geef alle alles iets
  le la les un une des ce cet cette ces mon ma mes je tu il elle nous vous ils elles du dans sur au aux
  pour avec par est sont etait ete ont ne pas et ou mais que qui quoi quand pourquoi comment montre cherche trouve tous toutes tout
  der das ein eine dieser diese dieses mein ich du er sie es wir ihr von auf zu fur bei uber ist sind war hat haben
  und oder aber welche wer wann wo warum wie zeig zeige such suche finde
  el los las una este esta mi yo para con por son fue y pero quien cuando donde como muestra busca todos
  של את אני אתה הוא היא אנחנו הם זה זאת אלה על עם אל מן כי כן או גם רק מה מי מתי איפה למה איך כמה האם יש היה תראה חפש מצא כל לי שלי
  דער די דאס אן פון אין אויף צו פאר מיט ביי איז זענען האט האבן איך דו ער זי מיר איר זיי און אדער אבער
  וואס ווער ווען וואו פארוואס וויאזוי וויפיל ווייז זוך געפין אלע מיין דיין מיך
`);

// "not", "without" and their relatives: the word after them is to be left out.
const NEGATE = set('not no without excluding exclude except zonder geen niet behalve sans sauf ohne kein keine ausser sin excepto בלי ללא חוץ נישט ניט');
// A brand asset is different from a chat about it. Keep its proper name
// searchable even when somebody has used the same name for a conversation.
const LOGO = set('logo logos logotype logotypes logotipo logotipos wordmark beeldmerk firmenlogo לוגו הלוגו לאגא לאגו לאָגאָ شعار логотип ロゴ');
const ISOLATE = set('only just alone isolated isolate extract extracted cutout enkel alleen uitsluitend los vrijstaand seulement uniquement seul isole nur alleine freigestellt solo solamente aislado רק בלבד אליין נאר בלויז فقط');
const ASSET_WORDS = set('transparent transparency standalone background remove cropped crop download copy png svg vector transparant doorzichtig achtergrond transparenten fond transparentes hintergrund fondo שקוף תן תביא תוציא גיב ברענג געב dame donne moi gib mir');

// A question, by its first word.
const QUESTION = set(`
  what whats when where who whom whose why how which did does do is are was were can could should has have will would
  wat wanneer waar wie waarom hoe welke hoeveel heeft hebben kan zal
  quoi quand ou qui pourquoi comment combien quel quelle quels est
  wann wo wer warum wie welche wieviel hat
  que cuando donde quien como cuanto
  מה מתי איפה מי למה איך כמה האם
  וואס ווען וואו ווער פארוואס וויאזוי וויפיל צי
`);

// What kind of thing: a filter, not a word to look for.
const KIND = table({
  image: 'photo, photos, picture, pictures, pic, pics, image, images, screenshot, screenshots, foto, fotos, foto s, afbeelding, afbeeldingen, plaatje, plaatjes, bild, bilder, imagen, imagenes, תמונה, תמונות, צילום, צילומים, בילד, בילדער, פאטא, פאטאס',
  video: 'video, videos, clip, clips, film, films, filmpje, filmpjes, movie, movies, video s, וידאו, וידיאו, סרטון, סרטונים, ווידעא, ווידיא, ווידעאס',
  document: 'document, documents, doc, docs, pdf, pdfs, documenten, dokument, dokumente, documento, documentos, מסמך, מסמכים, דאקומענט, דאקומענטן',
  audio: 'voice note, voice notes, voice message, voice messages, voicenote, voicenotes, audio, recording, recordings, spraakbericht, spraakberichten, opname, opnames, sprachnachricht, sprachnachrichten, message vocal, messages vocaux, nota de voz, notas de voz, הקלטה, הקלטות, הודעה קולית, הודעות קוליות, רעקארדירונג, רעקארדירונגען',
  message: 'message, messages, text, texts, bericht, berichten, berichtje, berichtjes, nachricht, nachrichten, mensaje, mensajes, הודעה, הודעות, מעסעדזש, מעסעדזשעס',
  chat: 'chat, chats, conversation, conversations, gesprek, gesprekken, conversatie, conversaties, unterhaltung, unterhaltungen, שיחה, שיחות, שמועס, שמועסן',
  topic: 'topic, topics, onderwerp, onderwerpen, thema, themen, sujet, sujets, נושא, נושאים, טעמע, טעמעס',
  album: 'album, albums, project, projects, projecten, אלבום, אלבומים, פרויקט, פרויקטים, פראיעקט',
  contact: 'contact, contacts, contacten, kontakt, kontakte, phone number, telefoonnummer, איש קשר, אנשי קשר, קאנטאקט',
});

// What kind of document. Unlike the kinds above these stay words to look for
// as well, in every language listed: a file called "Factuur 0042.pdf" that
// the AI never read is still an invoice.
const DOC_TYPE = {
  invoice: 'invoice, invoices, factuur, facturen, facture, factures, rechnung, rechnungen, factura, facturas, חשבונית, חשבוניות, אינוואויס, רעכענונג',
  quote: 'quote, quotes, quotation, quotations, offerte, offertes, devis, angebot, angebote, presupuesto, הצעת מחיר, הצעות מחיר',
  receipt: 'receipt, receipts, bon, bonnetje, bonnetjes, kassabon, kassaticket, quittung, quittungen, recibo, recibos, קבלה, קבלות',
  contract: 'contract, contracts, contracten, overeenkomst, overeenkomsten, agreement, agreements, contrat, contrats, vertrag, vertrage, contrato, contratos, חוזה, חוזים, הסכם, קאנטראקט',
  order: 'order, orders, bestelling, bestellingen, commande, commandes, bestellung, bestellungen, pedido, pedidos, הזמנה, הזמנות, באשטעלונג',
  price_list: 'price list, price lists, pricelist, prijslijst, prijslijsten, liste de prix, preisliste, מחירון',
  menu: 'menu, menus, menukaart, speisekarte, תפריט',
  letter: 'letter, letters, brief, brieven, lettre, lettres, carta, cartas, מכתב, מכתבים, בריוו',
  report: 'report, reports, rapport, rapporten, rapports, דוח, דוחות',
  spreadsheet: 'spreadsheet, spreadsheets, excel, xlsx, rekenblad, tabelle, גיליון',
  presentation: 'presentation, presentations, presentatie, presentaties, powerpoint, מצגת, מצגות',
  form: 'form, forms, formulier, formulieren, formulaire, formulaires, formular, formulare, טופס, טפסים',
  cv: 'cv, resume, curriculum vitae, קורות חיים',
  manual: 'manual, manuals, handleiding, handleidingen, mode d emploi, anleitung, הוראות הפעלה',
};
const DOC_TYPE_WORD = table(DOC_TYPE);
const docTypeWords = (type) => (DOC_TYPE[type] || '').split(',').map((w) => w.trim()).filter(Boolean);

const MONTH = table({
  0: 'january, jan, januari, janvier, januar, enero, ינואר, יאנואר',
  1: 'february, feb, februari, fevrier, februar, febrero, פברואר, פעברואר',
  2: 'march, mar, maart, mars, marz, marzo, מרץ, מרס, מערץ',
  3: 'april, apr, avril, abril, אפריל',
  4: 'may, mei, mai, mayo, מאי, מיי',
  5: 'june, jun, juni, juin, junio, יוני',
  6: 'july, jul, juli, juillet, julio, יולי',
  7: 'august, aug, augustus, aout, agosto, אוגוסט, אויגוסט',
  8: 'september, sep, sept, septembre, septiembre, ספטמבר, סעפטעמבער',
  9: 'october, oct, oktober, okt, octobre, octubre, אוקטובר, אקטאבער',
  10: 'november, nov, novembre, noviembre, נובמבר, נאוועמבער',
  11: 'december, dec, decembre, dezember, diciembre, דצמבר, דעצעמבער',
});
// Month names that are also ordinary words: a month only beside a year or
// after "in", "from", "since".
const MONTH_UNSURE = set('may mar mei mai mars jan sep dec');
const MONTH_LEAD = set('in from of during since until van uit sinds tot en dans depuis im seit de desde ב מ מאז אין פון זינט');

const TIME = table({
  today: 'today, vandaag, aujourd hui, heute, hoy, היום, היינט',
  yesterday: 'yesterday, gisteren, gestern, ayer, אתמול, נעכטן',
  this_week: 'this week, deze week, cette semaine, diese woche, esta semana, השבוע, די וואך',
  last_week: 'last week, vorige week, afgelopen week, la semaine derniere, semaine derniere, letzte woche, la semana pasada, semana pasada, שבוע שעבר, בשבוע שעבר, לעצטע וואך, פאריגע וואך',
  this_month: 'this month, deze maand, ce mois, diesen monat, este mes, החודש, דעם חודש',
  last_month: 'last month, vorige maand, afgelopen maand, le mois dernier, mois dernier, letzten monat, el mes pasado, mes pasado, חודש שעבר, בחודש שעבר, לעצטן חודש, פאריגן חודש',
  this_year: 'this year, dit jaar, cette annee, dieses jahr, este ano, השנה, היי יאר',
  last_year: 'last year, vorig jaar, afgelopen jaar, l annee derniere, annee derniere, letztes jahr, el ano pasado, ano pasado, שנה שעברה, בשנה שעברה, פאריגע יאר, לעצטע יאר',
});

const SORT = table({
  newest: 'latest, newest, most recent, recent, recently, lately, laatste, nieuwste, meest recente, onlangs, dernier, derniere, recemment, neueste, kurzlich, ultimo, reciente, האחרון, האחרונה, לאחרונה, לעצטע, לעצטנס',
  oldest: 'oldest, earliest, first ever, oudste, eerste, plus ancien, alteste, mas antiguo, הראשון, הישן, עלטסטע, ערשטע',
});

const DIRECTION = table({
  out: 'sent, i sent, we sent, verstuurd, verzonden, gestuurd, envoye, envoyes, gesendet, geschickt, enviado, שלחתי, ששלחתי, געשיקט',
  in: 'received, i got, we got, ontvangen, gekregen, erhalten, empfangen, bekommen, recibido, קיבלתי, שקיבלתי, באקומען',
});

// "from Van Dam", "met Lotte", "פון משה": the words after it may name a chat.
const PERSON_LEAD = set('from with van met avec von mit con עם מאת פון מיט ביי');

// "last 3 weeks", "afgelopen 10 dagen"
const SPAN_LEAD = set('last past previous afgelopen laatste vorige letzten letzte derniers dernieres ultimos ultimas');
const SPAN_UNIT = table({
  day: 'day, days, dag, dagen, tag, tage, tagen, jour, jours, dia, dias, יום, ימים, טאג, טעג',
  week: 'week, weeks, weken, woche, wochen, semaine, semaines, semana, semanas, שבוע, שבועות, וואך, וואכן',
  month: 'month, months, maand, maanden, monat, monate, monaten, mois, mes, meses, חודש, חודשים, חדשים',
});

module.exports = { STOP, NEGATE, QUESTION, KIND, DOC_TYPE_WORD, docTypeWords, MONTH, MONTH_UNSURE, MONTH_LEAD, TIME, SORT, DIRECTION, PERSON_LEAD, SPAN_LEAD, SPAN_UNIT, LOGO, ISOLATE, ASSET_WORDS };
