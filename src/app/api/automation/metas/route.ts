import {createAdminClient} from '@/lib/supabase/admin';
import {local,type Cycle} from '@/lib/sales-cycle';
import {notifySales} from '@/lib/sales-cycle-server';
export async function GET(request:Request){
  if(!process.env.CRON_SECRET||request.headers.get('authorization')!=='Bearer '+process.env.CRON_SECRET)
    return new Response(null,{status:401});
  const db=createAdminClient(),now=new Date(),day=local(now).slice(0,10);
  const {data,error}=await db.from('sales_cycles').select('*').lte('starts_on',day).gte('ends_on',day);
  if(error)return Response.json({ok:false},{status:503});
  const results=await Promise.allSettled((data as Cycle[]).map(c=>notifySales(db,c,now)));
  const ok=results.every(r=>r.status==='fulfilled');
  return Response.json({ok},{status:ok?200:503});
}
