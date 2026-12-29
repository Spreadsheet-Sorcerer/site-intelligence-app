import {useEffect,useId,useRef,useState} from 'react';
import {searchTrades,tradeLabel} from './trades.js';

const copy={
 en:['Search or select a trade','No matching trade. Try another term.','Choose a trade'],
 fr:['Rechercher ou sélectionner un métier','Aucun métier correspondant. Essayez un autre terme.','Choisir un métier'],
 es:['Busque o seleccione un oficio','No hay coincidencias. Pruebe otra búsqueda.','Seleccione un oficio'],
 ar:['ابحث عن مهنة أو اخترها','لا توجد نتائج. جرّب كلمة أخرى.','اختر المهنة'],
 uk:['Знайдіть або оберіть професію','Немає збігів. Спробуйте інший запит.','Оберіть професію'],
 de:['Gewerk suchen oder auswählen','Keine Treffer. Anderen Begriff eingeben.','Gewerk auswählen']
};

// The query is UI-only; the parent receives a listed canonical value (or empty).
// Existing unrecognised legacy values remain visible until explicitly corrected.
export default function TradePicker({value='',onChange,language='en',style={},label}) {
 const id=useId(),input=useRef(null),list=useRef(null);
 const [open,setOpen]=useState(false),[query,setQuery]=useState(''),[active,setActive]=useState(-1);
 const words=copy[language]||copy.en;
 const options=searchTrades(query,language);
 const display=value?tradeLabel(value,language):'';
 const choose=trade=>{onChange(trade);setQuery('');setOpen(false);setActive(-1)};
 const show=()=>{if(!open){setQuery('');setActive(-1);setOpen(true)}};
 const close=()=>{setOpen(false);setQuery('');setActive(-1)};
 useEffect(()=>{if(open&&active>=0)list.current?.children[active]?.scrollIntoView({block:'nearest'});},[active,open]);
 function keys(e) {
  if(e.key==='Escape'&&open){e.preventDefault();close();return;}
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
   e.preventDefault();
   if(!open){setOpen(true);setQuery('');setActive(0);return;}
   setActive(i=>options.length?Math.max(0,Math.min(options.length-1,i+(e.key==='ArrowDown'?1:-1))):-1);
  }else if(e.key==='Enter'&&open){e.preventDefault();if(active>=0&&options[active])choose(options[active]);else if(options.length===1)choose(options[0]);}
 }
 return <div style={{position:'relative',width:'100%',minWidth:0}} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))close()}}>
  <div style={{position:'relative'}}>
   <input ref={input} role="combobox" aria-label={label||words[2]} aria-expanded={open} aria-controls={id} aria-autocomplete="list" aria-activedescendant={open&&active>=0?id+'-'+active:undefined} autoComplete="off"
    style={{...style,paddingInlineEnd:36}} value={open?query:display} placeholder={open&&display?display:words[0]}
    onFocus={show} onClick={show}
    onChange={e=>{setOpen(true);setQuery(e.target.value);setActive(0);if(value)onChange('')}} onKeyDown={keys}/>
   <button type="button" tabIndex={-1} aria-label={words[2]} style={{position:'absolute',insetInlineEnd:8,top:'50%',transform:'translateY(-50%)',border:0,background:'transparent',color:'#AAB5C5',fontSize:20,cursor:'pointer'}} onMouseDown={e=>e.preventDefault()} onClick={()=>{if(open)close();else{input.current?.focus();show()}}}>⌄</button>
  </div>
  {open&&<div id={id} role="listbox" ref={list} style={{position:'absolute',zIndex:40,top:'100%',insetInline:0,marginTop:4,maxHeight:260,overflowY:'auto',background:'#111827',border:'1px solid #475569',borderRadius:8,boxShadow:'0 12px 28px #0005'}}>
   {options.length?options.map((trade,i)=><div key={trade} id={id+'-'+i} role="option" aria-selected={trade===value} tabIndex={-1} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(trade)} style={{padding:'12px 13px',cursor:'pointer',color:'#F9FAFB',background:i===active?'#254157':trade===value?'#173c38':'transparent',borderBottom:'1px solid #263448',fontSize:14}}>{tradeLabel(trade,language)}</div>):<div role="status" style={{padding:12,color:'#AAB5C5'}}>{words[1]}</div>}
  </div>}
 </div>
}
