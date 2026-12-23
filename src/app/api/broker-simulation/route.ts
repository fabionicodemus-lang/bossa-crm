import { NextResponse } from 'next/server';
import { getCurrentContext } from '@/lib/auth';
import { createAdminClient } from '@/lib/supabase/admin';
import { change,createQuote,inventory,listQuotes } from '@/lib/broker-simulation-server';

export async function POST(request:Request){
  const ctx=await getCurrentContext();
  if(!ctx||ctx.role==='viewer')return NextResponse.json({error:'Acesso negado.'},{status:403});
  const org=ctx.organization.id, db=createAdminClient(),manager=ctx.role==='admin';
  const b=await request.json().catch(()=>null);
  if(!b?.leadId)return NextResponse.json({error:'Contato inválido.'},{status:400});
  const {data:lead}=await db.from('leads').select('id').eq('organization_id',org).eq('id',b.leadId).eq('kind','corretor').is('archived_at',null).maybeSingle();
  if(!lead)return NextResponse.json({error:'Corretor não encontrado.'},{status:404});
  try{
    const units=await inventory(db,org);
    if(b.action==='create'){
      const unit=units.find(u=>u.id===b.unitId);
      if(!unit||unit.updated_at!==b.version||unit.tableVersion!==b.tableVersion)throw Error('Atualize a tabela antes de simular.');
      await createQuote(db,org,lead.id,unit,b.terms,ctx.userId);
    }else if(b.action==='approve'||b.action==='decline'){
      await change(db,org,lead.id,b.id,b.action,ctx.userId,manager);
    }else if(b.action!=='list')throw Error('Ação inválida.');
    return NextResponse.json({units,manager,quotes:await listQuotes(db,org,lead.id)});
  }catch(e){return NextResponse.json({error:e instanceof Error?e.message:'Falha ao simular.'},{status:409})}
}
