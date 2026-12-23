import {getCurrentContext} from '@/lib/auth';
import {createAdminClient} from '@/lib/supabase/admin';
import {board,currentCycle,notifySales,register,ReviewError} from '@/lib/sales-cycle-server';

async function run(req?:Request){
  const ctx=await getCurrentContext({redirectIfMissing:false});
  if(!ctx||!['admin','comercial'].includes(ctx.role))return Response.json({error:'Sem acesso.'},{status:403});
  const db=createAdminClient();
  try{
    const cycle=await currentCycle(db,ctx.organization.id);
    if(!cycle)return Response.json({error:'Nenhum plano comercial configurado.'},{status:404});
    if(req){
      if(!req.headers.get('content-type')?.startsWith('application/json'))return new Response(null,{status:415});
      const body=await req.json().catch(()=>null);
      if(!body||typeof body!=='object')return new Response(null,{status:400});
      await register(db,cycle,ctx,body);
      if(body.kind==='offer')await notifySales(db,cycle,new Date()).catch(()=>console.warn('Repetir aviso no agendamento'));
      return Response.json({ok:true});
    }
    return Response.json(await board(db,cycle),{headers:{'cache-control':'private, no-store'}});
  }catch(e){
    return e instanceof ReviewError?Response.json({error:e.message},{status:409}):
      Response.json({error:'Não foi possível verificar os dados da campanha. Atualize o histórico.'},{status:503});
  }
}
export async function GET(){return run()}
export async function POST(req:Request){return run(req)}
