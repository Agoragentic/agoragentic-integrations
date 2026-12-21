"""Mocked run tests, standard library only."""
import json
import runpy
import unittest
from unittest.mock import Mock, patch
from pathlib import Path
import urllib.error

here = Path(__file__).resolve().parent
mod = runpy.run_path(str(here/'first_task.py'))
Stop = mod['Stop']
run = mod['run']
one = ['--one-public-task']


class Check(unittest.TestCase):
    def setUp(self):
        self.env = {'AGORAGENTIC_API_KEY': 'amk_' + 'fixture'}
        self.io = Mock()
        self.io.public_text.return_value = 'Public    copy'
        listing = json.loads((here/'listing.fixture.json').read_bytes())
        self.c = dict(listing, id='local', review_status='approved')
        self.doc = dict(availability=dict(reason='platform_custody_frozen', paid_execution='temporarily_unavailable'),
                        capabilities=[dict(slug='other', price_per_unit=9), self.c])
        self.me = dict(agent=dict(status='active'))
        self.io.read.side_effect = [self.me, self.doc]
        self.client = self.io.sdk.return_value
        m = dict(status='success', invocation_id='local', receipt_id='rcpt_local', currency='USDC')
        self.a = dict(m, capability=dict(id='local'), cost=0, response=dict(cleaned_text='Public copy'))
        self.b = dict(m, cost_usdc=0)
        self.client.invoke.return_value = self.a
        self.client.receipt.return_value = dict(success=True, receipt=self.b)

    def test_offline(self):
        with patch('urllib.request.build_opener', side_effect=AssertionError):
            self.assertEqual(run([], self.io, {})['realCalls'], 0)
        self.io.read.assert_not_called()

    def test_check_only(self):
        self.assertEqual(run(['--check'], self.io, self.env)['calls'], 0)
        self.io.sdk.assert_not_called()
        self.io.public_text.assert_not_called()

    def test_auth_failure(self):
        with patch('urllib.request.build_opener') as mock:
            failure = urllib.error.HTTPError('example',401,'',{},None)
            self.addCleanup(failure.close)
            mock.return_value.open.side_effect = failure
            with self.assertRaisesRegex(Stop,'401'):
                mod['Operator']().read('/api/agents/me', self.env['AGORAGENTIC_API_KEY'])

    def test_no_key_or_bad_flag_or_ci(self):
        for args, env in [(one, {}), (one + ['--guess'], self.env), (one, dict(self.env, CI='1'))]:
            with self.assertRaises(Stop):
                run(args, self.io, env)
        self.io.read.assert_not_called()

    def test_terms_and_input(self):
        for field,value in [('price_per_unit',1),('price_per_unit','0'),('price_per_unit',False),
                            ('price_per_unit',None),('id','other/path'),('status','paused'),
                            ('currency','USD'),('verification_status','reachable'),('risk_flags',['risk']),
                            ('required_scopes',['pay']),('data_retention','indefinite'),('slug','echo')]:
            with self.subTest(field=field):
                self.setUp()
                self.c[field]=value
                with self.assertRaises(Stop):
                    run(one,self.io,self.env)
                self.io.sdk.assert_not_called()

    def test_other_stops(self):
        for variant in ['duplicate','private','terms','inactive','empty']:
            self.setUp()
            if variant=='duplicate': self.doc['capabilities'].append(self.c)
            if variant=='private': self.io.public_text.return_value='email@example.org'
            if variant=='terms': self.doc['availability']['paid_execution']='enabled'
            if variant=='inactive': self.me['agent']['status']='suspended'
            if variant=='empty': self.io.public_text.return_value=''
            with self.assertRaises(Stop):
                run(one, self.io, self.env)
            self.io.sdk.assert_not_called()

    def test_legacy_clients_and_ambiguous_consent(self):
        for source in ('assistant', 'directory'):
            with self.assertRaises(Stop):
                mod['check_sdk_version']('1.7.3', source)
            mod['check_sdk_version']('1.8.0', source)
            flag = '--opt-in-' + source
            for args in (['--check', flag], one + [flag, '--opt-in-direct']):
                with self.assertRaises(Stop):
                    run(args, self.io, self.env)
        self.io.read.assert_not_called()

    def test_consent_and_success(self):
        for extra in [[],['--opt-in-github'],['--opt-in-direct'],['--opt-in-assistant'],['--opt-in-directory']]:
            self.setUp()
            out=run(one+extra,self.io,self.env)
            self.assertTrue(out['receiptMatched'])
            self.assertEqual(out['cleanedText'],'Public copy')
            self.assertNotIn('local',json.dumps(out))
            self.assertEqual(self.io.read.call_args_list[-1].args,('/api/capabilities?search=cleanup',))
            self.assertEqual(self.io.sdk.call_args.kwargs['client_attribution'],bool(extra))
            self.assertEqual(self.io.sdk.call_args.kwargs['attribution_source'],
                             extra[0].removeprefix('--opt-in-') if extra else 'direct')
            self.client.invoke.assert_called_once_with('local',{'text':'Public    copy'},max_cost=0)
            self.client.receipt.assert_called_once_with('rcpt_local')

    def test_single_request_guard(self):
        guard = mod['OneRequest']()
        origin = mod['ORIGIN']
        args = (origin + '/api/invoke/local', b'{}', {}, 'POST')
        guard.allow('POST', '/api/invoke/local')
        guard.check('urllib.Request', args)
        with self.assertRaises(Stop):
            guard.check('urllib.Request', args)
        for url in ['https://elsewhere.invalid/', origin + '/other']:
            guard.allow('GET', '/api/commerce/receipts/rcpt_local')
            with self.assertRaises(Stop):
                guard.check('urllib.Request', (url, None, {}, 'GET'))

    def test_no_retry_on_mismatch(self):
        for where,field,value in [('a','status','failed'),('a','cost',1),('a','receipt_id','other'),
                                  ('a','reconciliation_required',True),('b','invocation_id','other'),
                                  ('b','cost_usdc','0'),('b','status','pending'),('b','receipt_id','wrong')]:
            self.setUp()
            getattr(self,where)[field]=value
            with self.assertRaises(Stop):
                run(one, self.io, self.env)
            self.client.invoke.assert_called_once()
            self.assertEqual(self.client.receipt.call_count,int(where=='b'))


if __name__=='__main__':
    unittest.main()
