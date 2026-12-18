import {NextResponse} from 'next/server';
import {getCurrentContext} from '@/lib/auth';
import {createAdminClient} from '@/lib/supabase/admin';
import {report} from '@/lib/plantao-insights-server';
import {options} from '@/lib/plantao-insights';

export const maxDuration=60;
export async function POST(req:Request){
  const ctx=await getCurrentContext();
  if(!ctx||!['admin','comercial'].includes(ctx.role))return NextResponse.json({error:'Acesso restrito.'},{status:403});
  const body=await req.json().catch(()=>null);
  const days=Number(body?.days);
  if(![7,30,90,365].includes(days))return NextResponse.json({error:'Período inválido.'},{status:400});
  const org=ctx.organization.id,db=createAdminClient();
  try{
    if(body.mark){
      const {id,key,field,value}=body.mark as {id:string;key:string;field:keyof typeof options;value:string};
      if(!id||!key||!Object.hasOwn(options,field)||!options[field].includes(value)|| (field!=='profile'&&ctx.role!=='admin'))
        return NextResponse.json({error:'Alteração não autorizada.'},{status:403});
      const row=(await report(db,org,days,id)).cases.find(c=>c.id===id&&c.key===key);
      if(!row||(field==='attribution'&&!row.won))return NextResponse.json({error:'Atualize a oportunidade.'},{status:409});
      const {error}=await db.from('activities').insert({organization_id:org,lead_id:id,user_id:ctx.userId,type:'plantao_insight_v1',
        title:'Plantão · '+row.ref,description:({profile:'Perfil',attribution:'Participação na venda',recovery:'Retomada'})[field]+' · '+value,
        metadata:{key,field,value}});
      if(error)throw Error();
    }
    return NextResponse.json({...await report(db,org,days),manager:ctx.role==='admin'},{headers:{'Cache-Control':'private, no-store'}});
  }catch{return NextResponse.json({error:'Não foi possível conferir todos os registros. Atualize para tentar novamente.'},{status:503})}
}
