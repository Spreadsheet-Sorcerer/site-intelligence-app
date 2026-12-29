// Canonical trade categories shared by worker registration and the manager directory.
// Keep this file identical in both repositories. Existing records are never migrated automatically.
export const TRADES = Object.freeze([
  'General Contractor','Civil / Site Services','Concrete / Formwork','Reinforcing Steel',
  'Structural Steel','Masonry','Waterproofing','Excavation / Earthworks','Crane / Hoisting',
  'Scaffolding','Mechanical / HVAC','Plumbing','Electrical','Fire Protection / Sprinklers',
  'Firestopping','Elevators','Window Wall / Glazing','Cladding / Envelope','Roofing',
  'Drywall / Framing','Insulation','Doors / Hardware','Millwork','Flooring / Tile',
  'Painting','Railings / Miscellaneous Metals','Landscaping','Cleaning','Testing / Inspection',
  'Consultant / Professional','Delivery / Supplier','Other',
  'Carpentry','Concrete Pumping','Demolition','Surveying','Traffic Control','Security',
  'Fire Alarm','Low Voltage / Access Control','Concrete Cutting / Coring','Building Automation / Controls'
]);
const key = value => String(value ?? '').trim().toLowerCase().replace(/\s*\/\s*/g,' / ').replace(/\s+/g,' ').replace(/[.,;:]+$/,'').trim();
const aliases = {
 'contractor':'General Contractor','general contractor':'General Contractor','gc':'General Contractor',
 'contractors':'General Contractor','general contractors':'General Contractor','general contractor (gc)':'General Contractor','general contractor / gc':'General Contractor','g.c':'General Contractor','general contracting':'General Contractor','southwest':'General Contractor','southwest properties':'General Contractor',
 'civil':'Civil / Site Services','site services':'Civil / Site Services',
 'concrete':'Concrete / Formwork','formwork':'Concrete / Formwork','concrete formwork':'Concrete / Formwork',
 'rebar':'Reinforcing Steel','reinforcement':'Reinforcing Steel','ironworker':'Reinforcing Steel',
 'steel':'Structural Steel','mason':'Masonry','bricklayer':'Masonry','bricklaying':'Masonry',
 'excavation':'Excavation / Earthworks','earthworks':'Excavation / Earthworks',
 'crane':'Crane / Hoisting','hoisting':'Crane / Hoisting','scaffold':'Scaffolding',
 'mechanical':'Mechanical / HVAC','hvac':'Mechanical / HVAC','sheet metal':'Mechanical / HVAC',
 'plumber':'Plumbing','electrician':'Electrical','electrical contractor':'Electrical',
 'sprinkler':'Fire Protection / Sprinklers','sprinklers':'Fire Protection / Sprinklers','fire protection':'Fire Protection / Sprinklers',
 'fire stop':'Firestopping','firestop':'Firestopping','elevator':'Elevators',
 'window wall':'Window Wall / Glazing','glazing':'Window Wall / Glazing','windows':'Window Wall / Glazing',
 'cladding':'Cladding / Envelope','envelope':'Cladding / Envelope','roofer':'Roofing',
 'drywall':'Drywall / Framing','framing':'Drywall / Framing','insulator':'Insulation',
 'doors':'Doors / Hardware','hardware':'Doors / Hardware','flooring':'Flooring / Tile','tile':'Flooring / Tile',
 'painter':'Painting','railings':'Railings / Miscellaneous Metals','miscellaneous metals':'Railings / Miscellaneous Metals',
 'landscaper':'Landscaping','cleaner':'Cleaning','inspection':'Testing / Inspection','testing':'Testing / Inspection',
 'consultant':'Consultant / Professional','engineer':'Consultant / Professional','delivery':'Delivery / Supplier','supplier':'Delivery / Supplier',
 'carpenter':'Carpentry','concrete pump':'Concrete Pumping','pump operator':'Concrete Pumping','demo':'Demolition',
 'surveyor':'Surveying','survey':'Surveying','flagger':'Traffic Control','fire alarms':'Fire Alarm',
 'access control':'Low Voltage / Access Control','low voltage':'Low Voltage / Access Control','coring':'Concrete Cutting / Coring',
 'concrete cutting':'Concrete Cutting / Coring','building automation':'Building Automation / Controls','controls':'Building Automation / Controls'
};
const canonical = new Map(TRADES.map(t=>[key(t),t]));
export function canonicalTrade(value) {
 const k=key(value);
 return canonical.get(k) || (Object.hasOwn(aliases,k)?aliases[k]:'');
}
export function tradeGroup(value) { return key(value) ? canonicalTrade(value)||'Other' : 'Unassigned'; }
export const TRADE_SELECT = {en:'Select trade',fr:'Sélectionnez le métier',es:'Seleccione el oficio',ar:'اختر المهنة',uk:'Оберіть професію',de:'Gewerk auswählen'};
// Translated display labels; stored values remain identical across languages.
// Review these labels with the safety team before public use.
const labels = {
 fr:'Entrepreneur général|Génie civil / services du chantier|Béton / coffrage|Acier d’armature|Acier de structure|Maçonnerie|Étanchéité|Excavation / terrassement|Grue / levage|Échafaudage|Mécanique / CVCA|Plomberie|Électricité|Protection incendie / gicleurs|Calfeutrement coupe-feu|Ascenseurs|Mur-fenêtre / vitrage|Revêtement / enveloppe|Toiture|Cloisons sèches / ossature|Isolation|Portes / quincaillerie|Menuiserie|Revêtements de sol / carrelage|Peinture|Garde-corps / métaux divers|Aménagement paysager|Nettoyage|Essais / inspection|Consultant / professionnel|Livraison / fournisseur|Autre|Charpenterie|Pompage de béton|Démolition|Arpentage|Contrôle de la circulation|Sécurité|Alarme incendie|Basse tension / contrôle d’accès|Sciage / carottage du béton|Automatisation / régulation du bâtiment',
 es:'Contratista general|Obra civil / servicios del sitio|Hormigón / encofrado|Acero de refuerzo|Acero estructural|Albañilería|Impermeabilización|Excavación / movimiento de tierras|Grúa / izado|Andamios|Mecánica / climatización|Fontanería|Electricidad|Protección contra incendios / rociadores|Sellado cortafuegos|Ascensores|Muro ventana / acristalamiento|Revestimiento / envolvente|Cubiertas|Paneles de yeso / estructura|Aislamiento|Puertas / herrajes|Carpintería|Pavimentos / azulejos|Pintura|Barandillas / metales diversos|Paisajismo|Limpieza|Ensayos / inspección|Consultor / profesional|Entrega / proveedor|Otro|Carpintería de obra|Bombeo de hormigón|Demolición|Topografía|Control de tráfico|Seguridad|Alarmas de incendio|Baja tensión / control de acceso|Corte / perforación de hormigón|Automatización / control de edificios',
 ar:'المقاول العام|الأعمال المدنية / خدمات الموقع|الخرسانة / القوالب|حديد التسليح|الفولاذ الإنشائي|أعمال البناء بالطوب|العزل المائي|الحفر / أعمال التربة|الرافعات / الرفع|السقالات|الميكانيكا / التكييف|السباكة|الكهرباء|الحماية من الحريق / الرشاشات|سد الفتحات المقاومة للحريق|المصاعد|الواجهات الزجاجية|الكسوة / غلاف المبنى|الأسقف|الجدران الجافة / الهياكل|العزل|الأبواب / الملحقات|النجارة|الأرضيات / البلاط|الدهان|الدرابزين / أعمال معدنية متنوعة|تنسيق الحدائق|التنظيف|الاختبار / التفتيش|استشاري / متخصص|التوصيل / المورد|أخرى|نجارة الإنشاء|ضخ الخرسانة|الهدم|المساحة|تنظيم المرور|الأمن|إنذار الحريق|الجهد المنخفض / التحكم في الدخول|قطع الخرسانة / الحفر|أتمتة المباني / التحكم',
 uk:'Генеральний підрядник|Цивільні роботи / мережі майданчика|Бетон / опалубка|Арматура|Сталеві конструкції|Кладка|Гідроізоляція|Земляні роботи|Кран / підйомні роботи|Риштування|Механічні системи / вентиляція|Сантехніка|Електрика|Протипожежні системи / спринклери|Вогнезахисне ущільнення|Ліфти|Віконні стіни / скління|Облицювання / оболонка|Покрівля|Гіпсокартон / каркас|Ізоляція|Двері / фурнітура|Столярні роботи|Підлога / плитка|Фарбування|Огородження / металовироби|Ландшафтні роботи|Прибирання|Випробування / інспекція|Консультант / фахівець|Доставка / постачальник|Інше|Теслярські роботи|Перекачування бетону|Демонтаж|Геодезія|Регулювання руху|Охорона|Пожежна сигналізація|Слабкострумові системи / контроль доступу|Різання / свердління бетону|Автоматизація / керування будівлею',
 de:'Generalunternehmer|Tiefbau / Baustellenversorgung|Beton / Schalung|Bewehrungsstahl|Stahlbau|Mauerwerk|Abdichtung|Aushub / Erdarbeiten|Kran / Hebearbeiten|Gerüstbau|Mechanik / HLK|Sanitär|Elektro|Brandschutz / Sprinkler|Brandschutzabschottung|Aufzüge|Fensterwand / Verglasung|Verkleidung / Gebäudehülle|Dacharbeiten|Trockenbau / Unterkonstruktion|Dämmung|Türen / Beschläge|Tischlerei|Bodenbeläge / Fliesen|Malerarbeiten|Geländer / Metallarbeiten|Garten- und Landschaftsbau|Reinigung|Prüfung / Inspektion|Beratung / Fachplanung|Lieferung / Lieferant|Sonstiges|Zimmererarbeiten|Betonpumpen|Abbruch|Vermessung|Verkehrssicherung|Sicherheitsdienst|Brandmeldeanlage|Schwachstrom / Zutrittskontrolle|Betonsägen / Kernbohren|Gebäudeautomation / Steuerung'
};
export function tradeLabel(trade, lang='en') {
 const translated = labels[lang]?.split('|');
 return translated?.length===TRADES.length ? translated[TRADES.indexOf(trade)]||trade : trade;
}

// Search English values, translations, and common industry aliases without accepting free text.
const fold = text => key(text).normalize('NFD').replace(/\p{Diacritic}/gu,'');
export function searchTrades(query='',lang='en') {
 const q=fold(query);
 const ranked=TRADES.map(trade=>{
  const terms=[trade,tradeLabel(trade,lang),...Object.entries(aliases).filter(([,target])=>target===trade).map(([term])=>term)].map(fold);
  const rank=!q?0:terms.some(term=>term.startsWith(q))?0:terms.some(term=>term.includes(q))?1:2;
  return {trade,rank};
 }).filter(x=>x.rank<2);
 return ranked.sort((a,b)=>a.rank-b.rank||(a.trade==='Other'?1:b.trade==='Other'?-1:a.trade==='General Contractor'?-1:b.trade==='General Contractor'?1:tradeLabel(a.trade,lang).localeCompare(tradeLabel(b.trade,lang),lang))).map(x=>x.trade);
}

// Company aliases are explicit, not fuzzy matches. Unknown employers stay editable/free text.
export function canonicalCompany(value) {
 const clean=String(value??'').trim().replace(/\s+/g,' ');
 const lookup=clean.toLowerCase().replace(/[.,;:]+$/,'').trim();
 return ['southwest','southwest properties'].includes(lookup)?'Southwest Properties':clean;
}
export function companyKey(value) { return canonicalCompany(value).toLocaleLowerCase('en-CA'); }
export function companyLabel(value) { return canonicalCompany(value)||'Unassigned'; }
