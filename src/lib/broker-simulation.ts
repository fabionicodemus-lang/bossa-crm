export type Terms = { price:number; entry:number; months:number; extras:number; extra:number; keys:number };
export type Unit = { id:string; label:string; terms:Terms; updated_at:string; tableVersion?:string };
export const money = (v:number) => (v/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
export function simulate(t:Terms) {
  if (![t.price,t.entry,t.months,t.extras,t.extra,t.keys].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=1e12)
    || t.months>600 || t.extras>100 || !t.price || Boolean(t.extra)!==Boolean(t.extras)) throw Error('Confira os valores e quantidades.');
  const balance = t.price-t.entry-t.extra*t.extras-t.keys;
  if (balance<0 || balance<t.months || (!t.months && balance)) throw Error('Confira o saldo e o prazo das mensais.');
  const monthly = t.months ? Math.floor(balance/t.months) : 0;
  const last = t.months ? balance-monthly*(t.months-1) : 0;
  const lines = ['Valor '+money(t.price),'Entrada '+money(t.entry)];
  if(t.months) lines.push(last===monthly ? t.months+' mensais de '+money(monthly) :
    (t.months-1)+' mensais de '+money(monthly)+' e a última de '+money(last));
  if(t.extras) lines.push(t.extras+' reforço(s) de '+money(t.extra));
  if(t.keys) lines.push('Nas chaves '+money(t.keys));
  return {monthly,last,description:lines.join('\n')};
}
export function isSpecial(t:Terms,u:Unit) {
  return (Object.keys(u.terms) as (keyof Terms)[]).some(k=>t[k]!==u.terms[k]);
}
