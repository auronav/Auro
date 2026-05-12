"""
SAP BTP Reconciliation Tool — Python Server
Uses confirmed SAP_COM_0002 SOAP services + auto-discovers available OData scenarios.
Run: python server.py
"""

import json, base64, uuid, os, urllib.request, urllib.parse, urllib.error, xml.etree.ElementTree as ET
from http.server import HTTPServer, BaseHTTPRequestHandler
from datetime import datetime, timedelta

# ── Config ────────────────────────────────────────────────────────────────────

def load_env():
    env = {}
    path = os.path.join(os.path.dirname(__file__), '.env')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    k, v = line.split('=', 1)
                    env[k.strip()] = v.strip()
    return env

ENV        = load_env()
SAP_BASE   = ENV.get('S4HANA_BASE_URL', '').rstrip('/')
SAP_USER   = ENV.get('S4HANA_USER', '')
SAP_PASS   = ENV.get('S4HANA_PASS', '')
SAP_CLIENT = ENV.get('SAP_CLIENT', '100')
GRIR_ACCT  = ENV.get('GRIR_ACCOUNT', '0019300000')
PORT       = int(ENV.get('PORT', '3000'))

# GL Balance OData service — set after user finds correct scenario
GL_BALANCE_SERVICE = ENV.get('GL_BALANCE_SERVICE', '')   # e.g. API_GLACCOUNT_BALANCE_SRV
GL_MASTER_SERVICE  = ENV.get('GL_MASTER_SERVICE',  '')   # e.g. API_GLACCOUNTMASTER_SRV

def is_sap_configured():
    return bool(SAP_BASE and SAP_USER and SAP_PASS)

def sap_auth():
    return 'Basic ' + base64.b64encode(f'{SAP_USER}:{SAP_PASS}'.encode()).decode()

# ── HTTP helper ────────────────────────────────────────────────────────────────

def http_get(url, extra_headers=None):
    req = urllib.request.Request(url)
    req.add_header('Authorization', sap_auth())
    req.add_header('Accept', 'application/json')
    req.add_header('sap-client', SAP_CLIENT)
    if extra_headers:
        for k, v in extra_headers.items():
            req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read().decode('utf-8')
            data = json.loads(body)
            return data.get('d', {}).get('results') or data.get('value') or data
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', errors='replace')
        err = Exception(f'HTTP {e.code}: {body[:400]}')
        err.http_code = e.code
        raise err

def odata_get(service, entity, params=None):
    params = params or {}
    parts  = []
    for k in ['$filter', '$select', '$expand', '$orderby', '$top', '$skip']:
        if k in params:
            val = urllib.parse.quote(params[k]) if k == '$filter' else params[k]
            parts.append(f'{k}={val}')
    url = f'{SAP_BASE}/sap/opu/odata/sap/{service}/{entity}'
    if parts:
        url += '?' + '&'.join(parts)
    return http_get(url)

def soap_post(endpoint_path, soap_body):
    """POST a SOAP request to a confirmed SAP_COM_0002 endpoint."""
    url  = f'{SAP_BASE}{endpoint_path}'
    data = soap_body.encode('utf-8')
    req  = urllib.request.Request(url, data=data, method='POST')
    req.add_header('Authorization', sap_auth())
    req.add_header('Content-Type', 'text/xml; charset=utf-8')
    req.add_header('sap-client', SAP_CLIENT)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.read().decode('utf-8')
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', errors='replace')
        err = Exception(f'SOAP HTTP {e.code}: {body[:400]}')
        err.http_code = e.code
        raise err

# ── Scenario Discovery ────────────────────────────────────────────────────────

# Confirmed services from SAP_COM_0303 (Finance - Accounting Analytics Integration)
CANDIDATE_SERVICES = [
    # SAP_COM_0303 confirmed services
    ('API_OPLACCTGDOCITEMCUBE_SRV', 'A_OperationalAcctgDocItemCube', {'$top':'1'}, 'Operational Journal Entry Item - Read (SAP_COM_0303 ✓)'),
    ('C_TRIALBALANCE_CDS',          'C_TRIALBALANCE',               {'$top':'1'}, 'Trial Balance - Read (SAP_COM_0303 ✓)'),
    ('API_GLACCOUNTLINEITEM',       'GLAccountLineItem',             {'$top':'1'}, 'G/L Account Line Items - Read (SAP_COM_0303 ✓)'),
    # Additional GL services to probe
    ('API_GLACCOUNT_BALANCE_SRV',   'A_GLAccountBalance',      {'$top':'1'}, 'GL Account Balance'),
    ('API_GLACCOUNTMASTER_SRV',     'A_GLAccountText',         {'$top':'1', '$select':'GLAccount'}, 'GL Account Master'),
    # AP/AR
    ('API_SUPPLIERINVOICE_SRV',     'A_SupplierInvoice',       {'$top':'1'}, 'Supplier Invoice (AP)'),
    ('API_CUSTOMER_INVOICE_SRV',    'A_CustomerInvoice',       {'$top':'1'}, 'Customer Invoice (AR)'),
]

def discover_available_apis():
    """Probe all candidate services. Returns (available, unavailable) lists."""
    available, unavailable = [], []
    for service, entity, params, label in CANDIDATE_SERVICES:
        try:
            odata_get(service, entity, params)
            available.append({'service': service, 'entity': entity, 'label': label})
            print(f'  ✅ {label}: {service}')
        except Exception as e:
            code = getattr(e, 'http_code', None)
            if code == 401:
                return None, None   # auth failure — stop probing
            unavailable.append({'service': service, 'label': label, 'code': code})
    return available, unavailable

# ── SOAP Journal Entry reader (SAP_COM_0002 confirmed) ────────────────────────

JOURNAL_ENTRY_READ_SOAP = """<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:glob="http://sap.com/xi/SAPGlobal20/Global">
  <soapenv:Header/>
  <soapenv:Body>
    <glob:JournalEntryBulkReplicationRequest>
      <MessageHeader>
        <ID>{msg_id}</ID>
        <CreationDateTime>{ts}</CreationDateTime>
      </MessageHeader>
      <JournalEntry>
        <CompanyCode>{company_code}</CompanyCode>
        <FiscalYear>{fiscal_year}</FiscalYear>
      </JournalEntry>
    </glob:JournalEntryBulkReplicationRequest>
  </soapenv:Body>
</soapenv:Envelope>"""

def fetch_journal_entries_soap(company_code, fiscal_year):
    """
    Read journal entries via the confirmed SOAP endpoint from SAP_COM_0002.
    Returns list of parsed journal entry dicts.
    """
    ts  = datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%SZ')
    mid = str(uuid.uuid4())
    body = JOURNAL_ENTRY_SOAP_READ = JOURNAL_ENTRY_READ_SOAP.format(
        msg_id=mid, ts=ts,
        company_code=company_code,
        fiscal_year=fiscal_year
    )
    try:
        xml_resp = soap_post(
            '/sap/bc/srt/scs_ext/sap/journalentrycreat erequestconfi',
            body
        )
        # Parse SOAP XML response
        root = ET.fromstring(xml_resp)
        ns   = {'s': 'http://schemas.xmlsoap.org/soap/envelope/'}
        entries = []
        for je in root.iter('JournalEntry'):
            entries.append({
                'AccountingDocument'   : je.findtext('AccountingDocument', ''),
                'CompanyCode'          : je.findtext('CompanyCode', ''),
                'FiscalYear'           : je.findtext('FiscalYear', ''),
                'PostingDate'          : je.findtext('PostingDate', ''),
                'AccountingDocumentType': je.findtext('AccountingDocumentType', ''),
            })
        return entries
    except Exception as e:
        print(f'  ⚠️  SOAP journal entry read failed: {e}')
        return []

# ── GL Balance fetcher — uses discovered service if available ─────────────────

def fetch_gl_balances(company_code, fiscal_year, fiscal_period):
    """
    Fetch GL balances using G/L Account Line Items service (API_GLACCOUNTLINEITEM)
    confirmed available under SAP_COM_0303. Aggregates per GL account.
    Filters by CompanyCode + FiscalYear; fiscal_period used only for labeling.
    """
    service = GL_BALANCE_SERVICE or 'API_GLACCOUNTLINEITEM'
    rows = odata_get(service, 'GLAccountLineItem', {
        '$filter': f"CompanyCode eq '{company_code}' and FiscalYear eq '{fiscal_year}'",
        '$select': 'GLAccount,CompanyCode,FiscalYear,FiscalPeriod,CompanyCodeCurrency,'
                   'AmountInCompanyCodeCurrency,DebitCreditCode,PostingDate',
        '$top': '50000'
    })
    rows = rows if isinstance(rows, list) else []
    accounts = {}
    for r in rows:
        gl  = r.get('GLAccount', '')
        if not gl:
            continue
        raw = r.get('AmountInCompanyCodeCurrency') or '0'
        amt = float(raw) if raw else 0.0
        dc  = r.get('DebitCreditCode', 'S')
        if gl not in accounts:
            accounts[gl] = {'glAccount': gl, 'companyCode': r.get('CompanyCode', company_code),
                            'fiscalYear': r.get('FiscalYear', fiscal_year),
                            'fiscalPeriod': fiscal_period,
                            'currency': r.get('CompanyCodeCurrency', ''),
                            'openingBalance': 0.0, 'periodDebits': 0.0,
                            'periodCredits': 0.0, 'closingBalance': 0.0}
        abs_amt = abs(amt)
        if dc == 'S':   # Debit (Soll)
            accounts[gl]['periodDebits']  += abs_amt
        else:            # Credit (Haben)
            accounts[gl]['periodCredits'] += abs_amt
    for a in accounts.values():
        a['closingBalance'] = round(a['periodDebits'] - a['periodCredits'], 2)
    return list(accounts.values())

def fetch_trial_balance(company_code, fiscal_year, fiscal_period):
    """
    C_TRIALBALANCE_CDS uses SAP analytics query parameters (not standard OData filter).
    Returns empty to trigger fallback to GL line items aggregation.
    """
    return []

def fetch_journal_entry_items(company_code, fiscal_year, fiscal_period):
    """
    Fetch journal entry line items via API_OPLACCTGDOCITEMCUBE_SRV (confirmed SAP_COM_0303).
    """
    rows = odata_get('API_OPLACCTGDOCITEMCUBE_SRV', 'A_OpLAcctgDocItemCube', {
        '$filter': f"CompanyCode eq '{company_code}' and FiscalYear eq '{fiscal_year}' and FiscalPeriod eq '{fiscal_period}'",
        '$select': 'CompanyCode,AccountingDocument,FiscalYear,FiscalPeriod,GLAccount,'
                   'PostingDate,DebitCreditCode,AmountInCompanyCodeCurrency,CompanyCodeCurrency,'
                   'DocumentItemText,AccountingDocumentType',
        '$top': '50000'
    })
    return rows if isinstance(rows, list) else []

def fetch_gl_master(company_code):
    service = GL_MASTER_SERVICE or 'API_GLACCOUNTMASTER_SRV'
    try:
        rows = odata_get(service, 'A_GLAccountText', {
            '$filter': "Language eq 'EN'",
            '$select': 'GLAccount,GLAccountName,AccountType,IsBalanceSheetAccount',
            '$top': '10000'
        })
        return {a.get('GLAccount', ''): a for a in (rows if isinstance(rows, list) else [])}
    except:
        return {}

def fetch_parked_docs(company_code, from_date, to_date):
    """Fetch reversed journal entry items as potential cut-off issues."""
    try:
        fy = from_date[:4]
        rows = odata_get('API_OPLACCTGDOCITEMCUBE_SRV', 'A_OperationalAcctgDocItemCube', {
            '$filter': f"CompanyCode eq '{company_code}' and FiscalYear eq '{fy}'",
            '$select': 'CompanyCode,AccountingDocument,AccountingDocumentType,PostingDate,AmountInCompanyCodeCurrency,CompanyCodeCurrency,GLAccount,IsReversed,IsReversal',
            '$top': '5000'
        })
        rows = rows if isinstance(rows, list) else []
        return [r for r in rows if r.get('IsReversed') or r.get('IsReversal')]
    except:
        return []

def fetch_open_grir(company_code, up_to_date):
    """Fetch GR/IR line items from GL account line items service."""
    try:
        fy = up_to_date[:4]
        rows = odata_get('API_GLACCOUNTLINEITEM', 'GLAccountLineItem', {
            '$filter': f"CompanyCode eq '{company_code}' and GLAccount eq '{GRIR_ACCT}' and FiscalYear eq '{fy}'",
            '$select': 'CompanyCode,AccountingDocument,GLAccount,AmountInCompanyCodeCurrency,CompanyCodeCurrency,PostingDate',
            '$top': '5000'
        })
        return rows if isinstance(rows, list) else []
    except:
        return []

# ── In-memory store ───────────────────────────────────────────────────────────

store = dict(runs=[], gl_results=[], co_results=[], summaries=[], snapshots=[], configs=[], discovery=[])
run_counter = [0]

def next_run_number():
    run_counter[0] += 1
    return f'RECON-{run_counter[0]:04d}'

def new_uuid():
    return str(uuid.uuid4()).replace('-', '')

def now_iso():
    return datetime.utcnow().isoformat() + 'Z'

# ── Validation ────────────────────────────────────────────────────────────────

def validate_gl_account(bal, master_map, snap_map, var_amt=0.01):
    opening  = bal['openingBalance']
    debits   = bal['periodDebits']
    credits  = bal['periodCredits']
    closing  = bal['closingBalance']
    computed = round(opening + debits - credits, 5)
    eq_var   = abs(closing - computed)
    master   = master_map.get(bal['glAccount'], {})
    snap     = snap_map.get(bal['glAccount'])
    result, msgs = 'PASS', []

    if eq_var > var_amt:
        result = 'FAIL'
        msgs.append(f"Balance equation mismatch: computed {computed:.2f}, system {closing:.2f}, variance {eq_var:.5f}")

    expected_balance = variance = variance_pct = None
    if snap:
        expected_balance = float(snap.get('balance', 0))
        variance = round(closing - expected_balance, 5)
        variance_pct = round((variance / abs(expected_balance)) * 100, 5) if expected_balance else None
        if abs(variance) > var_amt:
            result = 'FAIL'
            msgs.append(f"Snapshot mismatch: S/4 {closing:.2f} vs source {expected_balance:.2f}, variance {variance:.2f}")

    return {
        'ID': new_uuid(), 'glAccount': bal['glAccount'],
        'glAccountName': master.get('GLAccountName', ''),
        'accountType'  : master.get('AccountType', ''),
        'companyCode'  : bal['companyCode'], 'fiscalYear': bal['fiscalYear'],
        'fiscalPeriod' : bal['fiscalPeriod'], 'currency': bal['currency'],
        'openingBalance': opening, 'totalDebits': debits, 'totalCredits': credits,
        'closingBalance': closing, 'expectedBalance': expected_balance,
        'variance': variance if variance is not None else eq_var,
        'variancePct': variance_pct, 'debitCreditCheck': eq_var <= var_amt,
        'balanceCheck': eq_var <= var_amt, 'result': result, 'isReconciled': False,
        'message': ' | '.join(msgs) if msgs else 'All checks passed'
    }

def check_parked_doc(doc, cutoff):
    doc_date  = (doc.get('PostingDate') or doc.get('DocumentDate') or '')[:10]
    is_before = doc_date <= cutoff
    return {
        'ID': new_uuid(), 'checkType': 'PARKED_DOCUMENT', 'objectType': 'JOURNAL_ENTRY',
        'objectKey': doc.get('AccountingDocument', doc.get('PreliminaryPostingUUID', '')),
        'objectDescription': f"{doc.get('AccountingDocumentType','')} - {doc_date}",
        'companyCode': doc.get('CompanyCode', ''), 'documentType': doc.get('AccountingDocumentType', ''),
        'documentDate': doc_date, 'amount': float(doc.get('AmountInCompanyCodeCurrency') or 0),
        'currency': doc.get('CompanyCodeCurrency', ''), 'status': 'POSTED',
        'result': 'PASS', 'isBeforeCutOff': is_before,
        'discrepancy': None, 'actionRequired': None
    }

def check_grir(item, cutoff):
    post_date = (item.get('PostingDate') or '')[:10]
    is_before = post_date <= cutoff
    try:
        age = (datetime.strptime(cutoff, '%Y-%m-%d') - datetime.strptime(post_date, '%Y-%m-%d')).days
    except:
        age = 0
    sev = 'CRITICAL' if age > 30 else 'HIGH' if age > 7 else 'MEDIUM'
    return {
        'ID': new_uuid(), 'checkType': 'OPEN_GR_IR', 'objectType': 'GR_IR',
        'objectKey': item.get('AccountingDocument', ''),
        'objectDescription': f"GR/IR {item.get('AccountingDocument','')} age {age}d",
        'companyCode': item.get('CompanyCode', ''), 'documentType': 'WE', 'postingDate': post_date,
        'amount': float(item.get('AmountInCompanyCodeCurrency') or 0),
        'currency': item.get('CompanyCodeCurrency', ''), 'status': 'OPEN', 'severity': sev,
        'result': 'FAIL' if is_before else 'PASS', 'isBeforeCutOff': is_before,
        'discrepancy': f"Open GR/IR age {age}d not cleared" if is_before else None,
        'actionRequired': 'Post MIRO or raise accrual.' if is_before else None
    }

def execute_run(run):
    snap_map = {s['glAccount']: s for s in store['snapshots'] if s['run_ID'] == run['ID']}
    cfg      = next((c for c in store['configs'] if c.get('companyCode') == run['companyCode'] and c.get('isActive')), {})
    var_amt  = float(cfg.get('varianceThresholdAmt', 0.01))
    gl_results, co_results = [], []

    if run['runType'] in ('FULL', 'GL_ONLY'):
        balances   = fetch_gl_balances(run['companyCode'], run['fiscalYear'], run['fiscalPeriod'])
        master_map = fetch_gl_master(run['companyCode'])
        gl_results = [dict(validate_gl_account(b, master_map, snap_map, var_amt), run_ID=run['ID']) for b in balances]

    if run['runType'] in ('FULL', 'CUTOFF_ONLY'):
        cutoff = run['cutOffDate']
        from90 = (datetime.strptime(cutoff, '%Y-%m-%d') - timedelta(days=90)).strftime('%Y-%m-%d')
        parked = fetch_parked_docs(run['companyCode'], from90, cutoff)
        grir   = fetch_open_grir(run['companyCode'], cutoff)
        co_results = [dict(check_parked_doc(d, cutoff), run_ID=run['ID']) for d in parked] + \
                     [dict(check_grir(i, cutoff),        run_ID=run['ID']) for i in grir]

    store['gl_results'].extend(gl_results)
    store['co_results'].extend(co_results)

    all_res  = gl_results + co_results
    passed   = sum(1 for r in all_res if r['result'] == 'PASS')
    failed   = sum(1 for r in all_res if r['result'] == 'FAIL')
    warnings = sum(1 for r in all_res if r['result'] == 'WARNING')
    score    = round(((passed + warnings * 0.5) / len(all_res)) * 100, 2) if all_res else 100
    td       = sum(r.get('totalDebits', 0)  for r in gl_results)
    tc       = sum(r.get('totalCredits', 0) for r in gl_results)

    store['summaries'].append({
        'ID': new_uuid(), 'run_ID': run['ID'],
        'totalGLAccounts': len(gl_results),
        'glAccountsPassed': sum(1 for r in gl_results if r['result'] == 'PASS'),
        'glAccountsFailed': sum(1 for r in gl_results if r['result'] == 'FAIL'),
        'totalCutOffItems': len(co_results),
        'cutOffPassed': sum(1 for r in co_results if r['result'] == 'PASS'),
        'cutOffFailed': sum(1 for r in co_results if r['result'] == 'FAIL'),
        'trialBalanceMatch': abs(td - tc) <= 0.01,
        'glBalancesValid': all(r['result'] != 'FAIL' for r in gl_results),
        'cutOffDataValid': all(r['result'] != 'FAIL' for r in co_results),
        'overallScore': score
    })
    run.update({
        'status': 'COMPLETED', 'completedAt': now_iso(),
        'totalChecks': len(all_res), 'passedChecks': passed,
        'failedChecks': failed, 'warningChecks': warnings,
        'overallResult': 'FAIL' if failed else 'WARNING' if warnings else 'PASS'
    })

# ── HTTP Handler ──────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f'  {self.command} {self.path} → {args[1]}')

    def send_json(self, data, status=200):
        body = json.dumps(data, default=str).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', len(body))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, filepath):
        ext  = os.path.splitext(filepath)[1].lstrip('.')
        mime = {'html': 'text/html', 'js': 'application/javascript', 'css': 'text/css'}.get(ext, 'text/plain')
        try:
            with open(filepath, 'rb') as f:
                body = f.read()
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', len(body))
            self.end_headers()
            self.wfile.write(body)
        except FileNotFoundError:
            self.send_response(404); self.end_headers()

    def read_body(self):
        n = int(self.headers.get('Content-Length', 0))
        return json.loads(self.rfile.read(n)) if n else {}

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()

    def do_GET(self):
        p  = self.path.split('?')[0]
        qs = dict(urllib.parse.parse_qsl(self.path.split('?')[1])) if '?' in self.path else {}

        # ── SAP connection test ──────────────────────────────────────────────
        if p == '/api/sap/test':
            if not is_sap_configured():
                return self.send_json({'connected': False, 'message': 'SAP not configured in .env'})
            available, unavailable = discover_available_apis()
            if available is None:
                return self.send_json({'connected': False, 'message': 'Authentication failed — check credentials in .env'})
            store['discovery'] = available
            has_gl = any('GL Account Balance' in a['label'] for a in available)
            self.send_json({
                'connected'    : len(available) > 0,
                'hasGLBalance' : has_gl,
                'message'      : f'Connected. {len(available)} API(s) available.' if available else 'Connected but no APIs authorized yet.',
                'system'       : SAP_BASE,
                'client'       : SAP_CLIENT,
                'availableAPIs': [a['label'] + ' → ' + a['service'] for a in available],
                'unavailableAPIs': [u['label'] for u in (unavailable or []) if u.get('code') == 403]
            })

        # ── Scenario discovery (probe all candidates) ────────────────────────
        elif p == '/api/sap/discover':
            if not is_sap_configured():
                return self.send_json({'error': 'SAP not configured'})
            print('\n🔍 Discovering available SAP APIs...')
            available, unavailable = discover_available_apis()
            store['discovery'] = available or []
            self.send_json({
                'available'  : available or [],
                'unavailable': unavailable or [],
                'instruction': 'Add the service name of any GL Balance API found to your .env as GL_BALANCE_SERVICE=<service_name>'
            })

        # ── Runs ─────────────────────────────────────────────────────────────
        elif p == '/api/reconciliation/Runs':
            runs = sorted(store['runs'], key=lambda r: r['createdAt'], reverse=True)
            self.send_json({'value': runs})

        elif p.startswith('/api/reconciliation/Runs('):
            rid = p.split('(')[1].rstrip(')')
            run = next((r for r in store['runs'] if r['ID'] == rid), None)
            self.send_json(run or {'error': {'message': 'Not found'}}, 200 if run else 404)

        # ── GL Results ───────────────────────────────────────────────────────
        elif p == '/api/reconciliation/GLResults':
            rows = store['gl_results']
            flt  = qs.get('$filter', '')
            if 'run_ID eq' in flt:
                rid  = flt.split('run_ID eq')[-1].strip().strip("'").split("'")[0]
                rows = [r for r in rows if r.get('run_ID') == rid]
            self.send_json({'value': sorted(rows, key=lambda r: 0 if r['result'] == 'FAIL' else 1)})

        # ── Cut-Off Results ──────────────────────────────────────────────────
        elif p == '/api/reconciliation/CutOffResults':
            rows = store['co_results']
            flt  = qs.get('$filter', '')
            if 'run_ID eq' in flt:
                rid  = flt.split('run_ID eq')[-1].strip().strip("'").split("'")[0]
                rows = [r for r in rows if r.get('run_ID') == rid]
            self.send_json({'value': sorted(rows, key=lambda r: 0 if r['result'] == 'FAIL' else 1)})

        elif p == '/api/reconciliation/Summaries':
            self.send_json({'value': store['summaries']})

        elif p == '/api/reconciliation/Configs':
            self.send_json({'value': store['configs']})

        # ── Static files ─────────────────────────────────────────────────────
        elif p in ('/', '/index.html'):
            self.send_file(os.path.join(os.path.dirname(__file__), 'app', 'webapp', 'index.html'))
        else:
            fp = os.path.join(os.path.dirname(__file__), 'app', 'webapp', p.lstrip('/'))
            self.send_file(fp) if os.path.isfile(fp) else (self.send_response(404), self.end_headers())

    def do_POST(self):
        p    = self.path.split('?')[0]
        body = self.read_body()

        if p == '/api/reconciliation/triggerReconciliation':
            cc, fy, fp, cod = body.get('companyCode'), body.get('fiscalYear'), body.get('fiscalPeriod'), body.get('cutOffDate')
            if not all([cc, fy, fp, cod]):
                return self.send_json({'error': {'message': 'Missing required fields'}}, 400)
            run = {'ID': new_uuid(), 'runNumber': next_run_number(), 'companyCode': cc,
                   'fiscalYear': fy, 'fiscalPeriod': fp, 'cutOffDate': cod,
                   'runType': body.get('runType', 'FULL'), 'description': body.get('description', ''),
                   'status': 'RUNNING', 'createdAt': now_iso(), 'startedAt': now_iso(),
                   'totalChecks': 0, 'passedChecks': 0, 'failedChecks': 0, 'warningChecks': 0}
            store['runs'].append(run)
            self.send_json({'runId': run['ID'], 'runNumber': run['runNumber'], 'status': 'RUNNING', 'message': 'Run started.'})
            try:
                execute_run(run)
                print(f"  ✅ Run {run['runNumber']} completed — {run['passedChecks']} passed, {run['failedChecks']} failed")
            except Exception as e:
                run['status'] = 'FAILED'
                run['notes']  = str(e)
                print(f"  ❌ Run failed: {e}")

        elif p == '/api/reconciliation/getDashboard':
            runs = sorted(store['runs'], key=lambda r: r['createdAt'], reverse=True)
            last = runs[0] if runs else None
            last_sum = next((s for s in store['summaries'] if s['run_ID'] == last['ID']), {}) if last else {}
            self.send_json({
                'totalRuns'          : len(runs),
                'lastRunDate'        : last['createdAt'] if last else None,
                'lastRunStatus'      : last['status'] if last else None,
                'lastRunScore'       : last_sum.get('overallScore', 0),
                'openIssues'         : sum(1 for r in store['gl_results'] if r['result'] == 'FAIL') +
                                       sum(1 for r in store['co_results'] if r['result'] == 'FAIL'),
                'criticalIssues'     : sum(1 for r in store['co_results'] if r.get('severity') == 'CRITICAL'),
                'glAccountsValidated': len(store['gl_results']),
                'cutOffItemsChecked' : len(store['co_results']),
                'recentRuns': [{'runId': r['ID'], 'runNumber': r['runNumber'], 'runDate': r['createdAt'],
                                'status': r['status'], 'issues': r.get('failedChecks', 0),
                                'score': next((s['overallScore'] for s in store['summaries'] if s['run_ID'] == r['ID']), 0)}
                               for r in runs[:10]],
                'trendData': []
            })

        elif p == '/api/reconciliation/getTrialBalance':
            cc, fy, fp = body.get('companyCode'), body.get('fiscalYear'), body.get('fiscalPeriod')
            try:
                # Try native trial balance API first, fall back to aggregated line items
                tb_rows = fetch_trial_balance(cc, fy, fp)
                if tb_rows:
                    td = sum(float(r.get('DebitAmountInCompanyCodeCurrency') or r.get('DebitAmount') or 0) for r in tb_rows)
                    tc = sum(float(r.get('CreditAmountInCompanyCodeCurrency') or r.get('CreditAmount') or 0) for r in tb_rows)
                    vr = abs(td - tc)
                    currency = tb_rows[0].get('CompanyCodeCurrency', '') if tb_rows else ''
                    accounts = [{'glAccount': r.get('GLAccount',''), 'glAccountName': r.get('GLAccountName',''),
                                 'accountType': r.get('AccountType',''), 'openingBalance': float(r.get('OpeningBalance') or 0),
                                 'periodDebits': float(r.get('DebitAmountInCompanyCodeCurrency') or r.get('DebitAmount') or 0),
                                 'periodCredits': float(r.get('CreditAmountInCompanyCodeCurrency') or r.get('CreditAmount') or 0),
                                 'closingBalance': float(r.get('ClosingBalance') or 0)} for r in tb_rows]
                else:
                    balances   = fetch_gl_balances(cc, fy, fp)
                    master_map = fetch_gl_master(cc)
                    td = sum(b['periodDebits']  for b in balances)
                    tc = sum(b['periodCredits'] for b in balances)
                    vr = abs(td - tc)
                    currency = balances[0]['currency'] if balances else ''
                    accounts = [{'glAccount': b['glAccount'],
                                 'glAccountName': master_map.get(b['glAccount'], {}).get('GLAccountName', ''),
                                 'accountType': master_map.get(b['glAccount'], {}).get('AccountType', ''),
                                 'openingBalance': b['openingBalance'], 'periodDebits': b['periodDebits'],
                                 'periodCredits': b['periodCredits'], 'closingBalance': b['closingBalance']}
                                for b in balances]
                self.send_json({'companyCode': cc, 'fiscalYear': fy, 'fiscalPeriod': fp,
                                'currency': currency, 'totalDebits': td, 'totalCredits': tc,
                                'variance': vr, 'isBalanced': vr <= 0.01, 'accounts': accounts})
            except Exception as e:
                self.send_json({'error': {'message': str(e)}}, 500)

        elif p == '/api/reconciliation/validateGLBalances':
            cc, fy, fp = body.get('companyCode'), body.get('fiscalYear'), body.get('fiscalPeriod')
            try:
                balances   = fetch_gl_balances(cc, fy, fp)
                master_map = fetch_gl_master(cc)
                results    = [validate_gl_account(b, master_map, {}) for b in balances]
                td = sum(r['totalDebits']  for r in results)
                tc = sum(r['totalCredits'] for r in results)
                self.send_json({
                    'companyCode': cc, 'fiscalYear': fy, 'fiscalPeriod': fp,
                    'totalAccounts'  : len(results),
                    'validAccounts'  : sum(1 for r in results if r['result'] == 'PASS'),
                    'invalidAccounts': sum(1 for r in results if r['result'] != 'PASS'),
                    'totalVariance'  : sum(abs(r.get('variance') or 0) for r in results),
                    'trialBalanced'  : abs(td - tc) <= 0.01,
                    'issues': [{'glAccount': r['glAccount'], 'accountName': r['glAccountName'],
                                'issueType': r['result'], 'description': r['message'],
                                'amount': r.get('variance', 0), 'severity': 'HIGH'}
                               for r in results if r['result'] != 'PASS']
                })
            except Exception as e:
                self.send_json({'error': {'message': str(e)}}, 500)

        elif p == '/api/reconciliation/validateCutOffData':
            cc, cod = body.get('companyCode'), body.get('cutOffDate')
            try:
                from90 = (datetime.strptime(cod, '%Y-%m-%d') - timedelta(days=90)).strftime('%Y-%m-%d')
                parked = fetch_parked_docs(cc, from90, cod)
                grir   = fetch_open_grir(cc, cod)
                co_res = [check_parked_doc(d, cod) for d in parked] + [check_grir(i, cod) for i in grir]
                fails  = [r for r in co_res if r['result'] == 'FAIL']
                self.send_json({
                    'companyCode': cc, 'cutOffDate': cod,
                    'totalIssues': len(fails),
                    'criticalIssues': sum(1 for r in fails if r.get('severity') == 'CRITICAL'),
                    'unpostedDocuments': sum(1 for r in fails if r['checkType'] == 'PARKED_DOCUMENT'),
                    'parkedDocuments': len(parked), 'openGRIR': sum(1 for r in fails if r['checkType'] == 'OPEN_GR_IR'),
                    'missingAccruals': 0, 'isClean': len(fails) == 0,
                    'issues': [{'issueType': r['checkType'], 'objectType': r['objectType'],
                                'objectKey': r['objectKey'], 'description': r.get('objectDescription', ''),
                                'amount': r.get('amount', 0), 'currency': r.get('currency', ''),
                                'severity': r.get('severity', 'MEDIUM'), 'action': r.get('actionRequired', '')}
                               for r in fails]
                })
            except Exception as e:
                self.send_json({'error': {'message': str(e)}}, 500)

        elif p == '/api/reconciliation/uploadSnapshot':
            run_id = body.get('runId')
            run    = next((r for r in store['runs'] if r['ID'] == run_id), None)
            if not run:
                return self.send_json({'error': {'message': 'Run not found'}}, 404)
            text  = base64.b64decode(body.get('content', '')).decode('utf-8', errors='replace')
            lines = [l.strip() for l in text.split('\n') if l.strip()]
            hdrs  = [h.strip().strip('"') for h in lines[0].split(',')]
            recs  = []
            for line in lines[1:]:
                cols = [c.strip().strip('"') for c in line.split(',')]
                row  = dict(zip(hdrs, cols))
                gl   = row.get('GLAccount') or row.get('GL Account', '')
                if gl:
                    recs.append({'ID': new_uuid(), 'run_ID': run_id, 'glAccount': gl,
                                 'companyCode': run['companyCode'], 'currency': row.get('Currency', 'USD'),
                                 'balance': float(row.get('Balance') or row.get('Closing Balance') or 0)})
            store['snapshots'] = [s for s in store['snapshots'] if s['run_ID'] != run_id]
            store['snapshots'].extend(recs)
            self.send_json({'success': True, 'recordsLoaded': len(recs), 'message': f'Loaded {len(recs)} accounts'})

        elif p == '/api/reconciliation/compareWithSnapshot':
            run_id = body.get('runId')
            run    = next((r for r in store['runs'] if r['ID'] == run_id), None)
            if not run:
                return self.send_json({'error': {'message': 'Run not found'}}, 404)
            snaps = [s for s in store['snapshots'] if s['run_ID'] == run_id]
            if not snaps:
                return self.send_json({'error': {'message': 'No snapshot uploaded'}}, 400)
            try:
                balances = fetch_gl_balances(run['companyCode'], run['fiscalYear'], run['fiscalPeriod'])
                s4_map   = {b['glAccount']: b for b in balances}
                sn_map   = {s['glAccount']: s for s in snaps}
                keys     = list(set(list(s4_map) + list(sn_map)))
                details  = [{'glAccount': k,
                             's4Balance'    : s4_map[k]['closingBalance'] if k in s4_map else 0,
                             'sourceBalance': float(sn_map[k].get('balance', 0)) if k in sn_map else 0,
                             'variance'     : round((s4_map[k]['closingBalance'] if k in s4_map else 0) -
                                                    float(sn_map[k].get('balance', 0) if k in sn_map else 0), 5),
                             'result': 'MATCH' if abs((s4_map[k]['closingBalance'] if k in s4_map else 0) -
                                                      float(sn_map[k].get('balance', 0) if k in sn_map else 0)) <= 0.01
                                       else 'MISMATCH'} for k in keys]
                mm = [d for d in details if d['result'] == 'MISMATCH']
                self.send_json({'totalAccounts': len(keys), 'matched': len(keys) - len(mm),
                                'mismatched': len(mm), 'totalVariance': sum(abs(d['variance']) for d in mm),
                                'currency': balances[0]['currency'] if balances else '', 'details': details})
            except Exception as e:
                self.send_json({'error': {'message': str(e)}}, 500)

        elif '/exportReport' in p:
            rid  = p.split('(')[1].split(')')[0] if '(' in p else ''
            run  = next((r for r in store['runs'] if r['ID'] == rid), None)
            if not run:
                return self.send_json({'error': {'message': 'Not found'}}, 404)
            report = {'run': run,
                      'glResults'   : [r for r in store['gl_results'] if r.get('run_ID') == rid],
                      'cutOffResults': [r for r in store['co_results'] if r.get('run_ID') == rid],
                      'summary'     : next((s for s in store['summaries'] if s['run_ID'] == rid), {})}
            js = json.dumps(report, indent=2, default=str).encode()
            self.send_json({'downloadUrl': 'data:application/json;base64,' + base64.b64encode(js).decode(),
                            'fileName': f"recon_{run['runNumber']}.json", 'fileSize': len(js)})

        elif p == '/api/reconciliation/Configs':
            cfg = dict(body, ID=new_uuid(), createdAt=now_iso())
            store['configs'].append(cfg)
            self.send_json(cfg, 201)

        else:
            self.send_json({'error': {'message': 'Not found'}}, 404)

# ── Start ─────────────────────────────────────────────────────────────────────

if __name__ == '__main__':
    server = HTTPServer(('0.0.0.0', PORT), Handler)
    print(f'\n╔══════════════════════════════════════════════════════╗')
    print(f'║  SAP Reconciliation Tool                             ║')
    print(f'╠══════════════════════════════════════════════════════╣')
    print(f'║  URL    : http://localhost:{PORT}                        ║')
    print(f'║  System : {SAP_BASE[:45]}  ║')
    print(f'╚══════════════════════════════════════════════════════╝')
    print(f'\n🔍 Discovering available SAP APIs at startup...')
    if is_sap_configured():
        available, _ = discover_available_apis()
        store['discovery'] = available or []
        if available:
            print(f'\n✅ {len(available)} API(s) ready:')
            for a in available:
                print(f'   • {a["label"]}')
        else:
            print('\n⚠️  No APIs authorized yet.')
            print('   Go to http://localhost:3000 → click the SAP status badge → see which scenarios to create.')
    print()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nServer stopped.')
