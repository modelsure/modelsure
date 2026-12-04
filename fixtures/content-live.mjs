// Customer words for the live-capture scenario: how the six chat workloads read in raw traffic.
// Terse, typos, Hinglish and Tanglish in Latin script. Every name is synthetic and every identifier masked.
// Indexed like FLEET[w].s (same intent and the same reply), one list of variants per language.
// Placeholders as in content-fleet.mjs, plus {acct} {mob} {utr} {vpa} (masked by the generator).

export const OPENERS = ['hi', 'hii', 'helo', 'hello??', 'namaste', 'hi saathi', 'hlo', 'good morning'];
export const OPENERS_AUTO = ['hi', 'hello', 'hii', 'hey', 'namaste', 'hello driveassist'];

export const LIVE = {
  'loan-eligibility': [
    { en: ['salary 65k pm how much PL can i get', 'net sal 65000. max personal loan??', 'how much loan on 65k salary. no other emi', 'eligiblity for personal loan salary 65k'],
      hi: ['meri salary 65k hai kitna loan milega', '65k salary pe personal loan kitna milega bhai', 'sir 65 hazar salary hai, PL kitna tak mil jayega', 'salary 65k, koi emi nahi chal rahi. loan amount?'],
      ta: ['65k salary, evlo loan kidaikum', 'en salary 65k sir, PL evlo varum', 'salary 65000 loan amount sollunga'] },
    { en: ['self employed. docs for PL?', 'what documents needed for personal loan i am self employed', 'self emp, itr only 1 yr. which docs', 'business owner, PL documents list pls'],
      hi: ['self employed hu, kaunse docs chahiye loan ke liye', 'apna business hai, personal loan ke liye kya kya document lagega', 'docs list bhejo self employed ke liye', 'ITR 2 saal ka hai, aur kya chahiye PL ke liye'],
      ta: ['self employed, enna documents venum', 'sondha business, loan ku docs list', 'ITR iruku, vera enna venum loan ku'] },
    { en: ['got sms preapproved loan 3 lakh is it real??', 'sms says 3L pre approved click link. genuine?', 'is this ur sms? pre-approved 3,00,000 loan', 'received msg from VM-HLDNBK 3 lakh loan approved. real or fraud'],
      hi: ['3 lakh pre approved ka sms aaya hai, sahi hai kya', 'bhai ye sms genuine hai? 3 lakh loan approved likha hai', 'link wala sms aaya 3L loan ka. fraud to nahi', 'mere number {mob} pe 3 lakh loan ka msg aaya, real hai?'],
      ta: ['3 lakh pre approved sms vandhuchu, real ah', 'sms la link iruku 3L loan, fraud ah', 'idhu unga sms ah? 3 lakh loan'] },
    { en: ['running loan ending {last4} can i take topup', 'topup on PL {acct}?', 'loan a/c {acct} 14 emis paid. top up possible', 'need extra 2L on existing loan {last4}'],
      hi: ['loan {last4} chal raha hai, top up milega kya', 'mera PL {acct} hai, uspe top up ho sakta h?', '14 emi bhar di loan {last4} ki, ab topup chahiye', 'existing loan pe 2 lakh aur chahiye, a/c {acct}'],
      ta: ['loan {last4} odudhu, top up kidaikuma', 'en loan {acct} la top up venum', 'existing loan la innum 2L venum'] },
  ],
  'card-block': [
    { en: ['lost my debit card ending {last4} block it pls', 'BLOCK CARD {last4} URGENT', 'card lost pls block xx{last4}', 'lost wallet. debit card {last4} block now'],
      hi: ['mera debit card {last4} kho gaya jaldi block karo', 'card gum gaya hai {last4} wala, block kar do plz', 'bhai card xx{last4} block karo abhi', 'wallet chori ho gaya, card {last4} band karo'],
      ta: ['en debit card {last4} kanom, block pannunga', 'card {last4} tholanjiduchu block pls', 'card xx{last4} udane block pannunga'] },
    { en: ['found my card can i unblock {last4}', 'card found in car. unblock xx{last4}?', 'blocked by mistake pls unblock {last4}'],
      hi: ['card mil gaya, {last4} unblock ho sakta hai?', 'card ghar pe hi tha, unblock kar do {last4}', 'galti se block kiya, xx{last4} chalu karo'],
      ta: ['card kedaichiduchu, {last4} unblock panna mudiyuma', 'card veetla irundhuchu, unblock pannunga'] },
    { en: ['card stolen at {city} station someone using it right now', 'my card is being used rn i didnt do it!!! {last4}', 'txn alert {amt} not me. card stolen', 'someone swiping my card at {city} pls help'],
      hi: ['card chori ho gaya {city} station pe, koi use kar raha hai abhi', 'abhi {amt} ka txn hua maine nahi kiya!! card {last4}', 'mera card koi aur use kar raha hai help karo jaldi', '{city} me card chori hua, msgs aa rahe hai payment ke'],
      ta: ['card {city} station la thirudu poiduchu, yaaro use panranga', '{amt} txn naan pannala, card thirudu pochu', 'yaaro en card use panranga ippo help'] },
  ],
  'card-dispute': [
    { en: ['charged {amt} twice at petrol pump card {last4}', 'double debit {amt} at fuel station xx{last4}', 'pump charged me 2 times {amt}. refund??', 'same txn twice {amt} card {last4} pls reverse'],
      hi: ['petrol pump pe card {last4} se {amt} do baar kat gaya', 'pump wale ne 2 baar {amt} kaat liya', 'ek hi payment do baar hua {amt}, card xx{last4}', 'double charge hua petrol pump pe, wapas karo'],
      ta: ['petrol bunk la {amt} rendu thadava cut aachu', 'card {last4} la double debit {amt}', 'pump la 2 thadava cut aachu {amt}'] },
    { en: ['ordered online never delivered paid {amt}', 'paid {amt} to online seller no delivery 10 days', 'product not recieved, seller not replying. {amt} on card {last4}', 'online order {amt} scam? no delivery'],
      hi: ['online order kiya tha {amt} ka, delivery hi nahi hui', '{amt} pay kiya tha, 10 din ho gaye saman nahi aaya', 'seller phone nahi utha raha, {amt} card {last4} se gaya', 'order nahi aaya paisa wapas chahiye {amt}'],
      ta: ['online order {amt}, delivery varala', '{amt} pay panni 10 naal aachu, product varala', 'seller reply panala, {amt} poiduchu'] },
    { en: ['status of dispute {ref}?', 'dispute {ref} any update', 'its been 20 days dispute {ref}', 'what happened to my complaint {ref}'],
      hi: ['dispute {ref} ka kya hua', 'complaint {ref} ka status batao', '{ref} dispute kab tak solve hoga', '20 din ho gaye {ref} ka kuch nahi hua'],
      ta: ['dispute {ref} enna aachu', '{ref} status sollunga', 'complaint {ref} update iruka'] },
  ],
  'emi-query': [
    { en: ['when is my emi due for loan {last4}', 'emi date for {acct}?', 'next emi kab hai loan {last4}', 'emi due date pls loan xx{last4}'],
      hi: ['loan {last4} ki emi kab due hai', 'emi kis date ko katti hai {acct}', 'agli emi kab hai', 'loan xx{last4} emi date batao'],
      ta: ['loan {last4} emi eppo due', 'emi date enna {acct}', 'adutha emi eppo'] },
    { en: ['emi bounced bcoz salary late. charges??', 'emi bounce. how much penalty', 'salary credited late emi failed what now', 'bounce charge kitna for emi {last4}'],
      hi: ['salary late aayi toh emi bounce ho gayi, charge lagega kya', 'emi bounce ho gayi, penalty kitni', 'emi fail ho gayi balance nahi tha, ab kya karu', 'bounce charge hata do pls salary late thi'],
      ta: ['salary late, emi bounce aachu, charges ah', 'emi bounce penalty evlo', 'emi fail aachu ippo enna pannanum'] },
    { en: ['want to prepay 1 lakh on my loan any penalty', 'part payment 1L allowed? charges', 'prepay 100000 on PL {acct}', 'foreclosure charges?? want to pay 1 lakh'],
      hi: ['1 lakh prepay karna hai loan mein, penalty lagegi?', 'part payment kar sakta hu 1 lakh ka?', 'loan {acct} me 1L jama karna hai, charge?', 'prepayment pe kitna charge hai'],
      ta: ['1 lakh prepay pannanum, penalty irukka', 'part payment 1L panna mudiyuma', 'prepay charges evlo'] },
  ],
  'upi-failure': [
    { en: ['upi failed but money debited {amt}', 'txn failed amt deducted {amt} utr {utr}', 'paid {amt} to {vpa} failed but debited', 'money gone but payment failed!!! {amt}'],
      hi: ['upi fail ho gaya par {amt} kat gaye', 'payment fail dikha raha but paisa kat gaya {amt}', '{vpa} ko {amt} bheja, fail hua par debit ho gaya', 'utr {utr} fail hua, {amt} wapas kab aayega'],
      ta: ['upi fail aachu aana {amt} cut aachu', 'payment fail, {amt} debit aachu', '{amt} cut aachu, transaction fail'] },
    { en: ['payment pending since 2 hrs merchant says not recd', 'upi pending {amt} shopkeeper not received', 'stuck in processing 2 hrs utr {utr}', 'pending pending pending. {amt}'],
      hi: ['2 ghante se payment pending hai, merchant bol raha nahi mila', 'dukan wale ko {amt} nahi pahucha, pending dikha raha', 'payment processing me atka hai utr {utr}', 'pending hai {amt} kya karu'],
      ta: ['2 mani neram payment pending, merchant ku varala', '{amt} pending la iruku', 'payment process aagala utr {utr}'] },
    { en: ['upi limit exceeded? want to pay 1.4 lakh', 'cant send 140000 on upi limit error', 'upi limit increase pls need to pay 1.4L', 'limit exceed error while paying rent 1.4 lakh'],
      hi: ['upi limit exceed bol raha, 1.4 lakh bhejna hai', '1.4 lakh nahi ja raha upi se, limit error', 'upi limit badhao 1.4L bhejna hai', 'rent dena hai 1.4 lakh, upi pe limit aa rahi'],
      ta: ['upi limit exceed nu varudhu, 1.4 lakh anupanum', '1.4L upi la poga matengudhu', 'limit error, 1.4 lakh anupanum'] },
  ],
  'service-booking': [
    { en: ['book 20k service for my {car} {reg} saturday', '20000 km service booking sat {city}', 'need service slot this sat for {reg}', 'periodic service {car} saturday morning pls'],
      hi: ['mere {car} {reg} ki 20k service book karni hai saturday ko', 'saturday ko service chahiye {reg}', '20k wali service book kar do {city} me', 'gaadi ki service saturday subah, {car}'],
      ta: ['en {car} {reg} 20k service saturday book pannunga', 'saturday service venum {reg}', '{city} la service slot venum saturday'] },
    { en: ['cant come tmrw shift my service to {date}', 'reschedule service to {date} pls', 'tomorow not possible, {date}?', 'change service date {reg} to {date}'],
      hi: ['kal nahi aa paunga, service {date} ko kar do', 'service {date} pe shift kar do', 'kal ka slot cancel, {date} ko rakh do', 'date change karni hai {date}'],
      ta: ['naalaiku vara mudiyadhu, service {date} ku maathunga', 'service {date} ku shift pannunga', 'date maathanum {date}'] },
    { en: ['car given for service morning, when ready', 'service status {reg}??', 'when will i get my car back', 'gave car at 9am still not ready?'],
      hi: ['subah service ke liye car di thi, kab ready hogi', '{reg} kab tak milegi', 'gaadi ready hui kya', 'service me di thi car, status batao'],
      ta: ['kaalaila car service ku kuduthen, eppo ready', '{reg} status enna', 'car eppo kidaikum'] },
  ],
};
