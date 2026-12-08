"""No fixtures pretending to be engine runs: just unit tests for gates, outcomes, failure paths."""
import multiprocessing as mp
import queue
import time
import unittest
from benchmark import deliver, stop
from scoring import match, summarize

def hung(conn):
    time.sleep(10)

def normal(conn):
    b=conn.recv();conn.send(('COMPLETE',len(b)));conn.recv()

class Contracts(unittest.TestCase):
    def test_cold_hang_is_bounded_before_large_page_delivery_and_next_works(self):
        ctx=mp.get_context('spawn');data=b'z'*(2*1024*1024)
        p,c=ctx.Pipe();proc=ctx.Process(target=hung,args=(c,));proc.start();c.close()
        start=time.monotonic();q,t=deliver(p,data)
        with self.assertRaises(queue.Empty):q.get(timeout=.25)
        stop(proc,p,force=True);t.join(1);self.assertFalse(t.is_alive());self.assertFalse(proc.is_alive())
        self.assertLess(time.monotonic()-start,3)
        p,c=ctx.Pipe();proc=ctx.Process(target=normal,args=(c,));proc.start();c.close()
        try:
            q,t=deliver(p,data);self.assertEqual(q.get(timeout=3),('COMPLETE',len(data)))
        finally:stop(proc,p)
    def test_box_straddling_column_with_center_inside_is_not_safe(self):
        g={'row_id':'1','source':{'y0':.1,'y1':.4,'columns':{'lot':[.2,.5]}}}
        b={'x':.19,'y':.2,'width':.05,'height':.02}
        r={'bbox':{'x':.1,'y':.18,'width':.7,'height':.1},'fields':{'lot':[{'literal':'001','bbox':b}]}}
        _,err,tp=match([g],[r],'p');self.assertEqual(tp,1);self.assertEqual(err[0]['error'],'cross_column')
    def test_duplicate_rows_with_critical_field_are_not_matched_to_one_gold(self):
        g={'row_id':'1','source':{'y0':.1,'y1':.4,'columns':{'quantity':[0,1]}}}
        b={'x':.1,'y':.2,'width':.1,'height':.02}
        r={'bbox':b,'fields':{'quantity':[{'literal':'2','bbox':b}]}}
        _,err,tp=match([g],[r,r],'p');self.assertEqual(tp,0);self.assertEqual(len(err),2)
    def test_partial_run_cannot_score_as_full(self):
        with self.assertRaisesRegex(ValueError,'incomplete'):
            summarize([{'file':'p001.png'}],None,[],lambda _:[])
