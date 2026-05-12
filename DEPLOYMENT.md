# BTP Cut-Off Reconciliation Tool — Deployment Guide

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    SAP BTP Cloud Foundry                     │
│                                                             │
│  ┌──────────────┐    ┌──────────────┐    ┌───────────────┐ │
│  │  Fiori / UI  │───▶│  CAP Node.js │───▶│  HANA Cloud   │ │
│  │  (HTML5 App) │    │  (recon-srv) │    │  (HDI Schema) │ │
│  └──────────────┘    └──────┬───────┘    └───────────────┘ │
│                             │                               │
│                    ┌────────▼────────┐                      │
│                    │  Destination    │                      │
│                    │  Service        │                      │
│                    └────────┬────────┘                      │
└─────────────────────────────┼───────────────────────────────┘
                              │ OData APIs
                    ┌─────────▼─────────┐
                    │  S/4HANA Public   │
                    │  Cloud Tenant     │
                    └───────────────────┘
```

## Prerequisites

- SAP BTP subaccount with Cloud Foundry environment enabled
- SAP HANA Cloud instance
- SAP S/4HANA Public Cloud tenant with API access
- BTP Destination configured for S/4HANA
- `cf` CLI installed and logged in
- `mbt` (MTA Build Tool) installed: `npm install -g mbt`
- `@sap/cds-dk` installed: `npm install -g @sap/cds-dk`

## Step 1 — Configure BTP Destination

In BTP Cockpit → Connectivity → Destinations, create:

| Property            | Value                                          |
|---------------------|------------------------------------------------|
| Name                | `S4HANA_PUBLIC_CLOUD`                          |
| Type                | `HTTP`                                         |
| URL                 | `https://<tenant>.s4hana.ondemand.com`         |
| Authentication      | `BasicAuthentication` or `OAuth2ClientCredentials` |
| ProxyType           | `Internet`                                     |
| Additional Property | `sap-client` = `100` (your client number)      |

### Required S/4HANA API Scopes (Communication Arrangements)

Enable these Communication Scenarios in S/4HANA Public Cloud:

| Scenario ID                              | Purpose                    |
|------------------------------------------|----------------------------|
| `SAP_COM_0002`                           | G/L Account API            |
| `SAP_COM_0071`                           | Journal Entry API          |
| `SAP_COM_0014`                           | Fixed Asset API            |
| `SAP_COM_0058`                           | Supplier Invoice API       |
| `SAP_COM_0009`                           | Customer Invoice API       |

## Step 2 — Build & Deploy

```bash
# Install dependencies
npm install

# Build CAP project
cds build --production

# Build MTA archive
mbt build

# Deploy to Cloud Foundry
cf login -a https://api.cf.<region>.hana.ondemand.com
cf target -o <org> -s <space>
cf deploy mta_archives/btp-reconciliation-tool_1.0.0.mtar
```

## Step 3 — Post-Deployment Configuration

1. **Assign Role Collections** in BTP Cockpit → Security → Role Collections:
   - `Reconciliation_Administrator` → Finance team leads
   - `Reconciliation_Operator` → Migration team members
   - `Reconciliation_Viewer` → Auditors / stakeholders

2. **Set environment variable** (if needed):
   ```bash
   cf set-env recon-srv CHART_OF_ACCOUNTS INT
   cf set-env recon-srv GRIR_ACCOUNT 0019300000
   cf restage recon-srv
   ```

## Step 4 — Local Development

```bash
cp .env.example .env
# Edit .env with your S/4HANA credentials

npm install
cds watch
# Opens at http://localhost:4004
```

## Reconciliation Workflow

```
1. Upload source snapshot (CSV from legacy/staging system)
        ↓
2. Trigger Reconciliation Run
   ├── GL Balance Validation
   │   ├── Fetch S/4HANA GL balances via API_GLACCOUNT_BALANCE_SRV
   │   ├── Validate opening + debits - credits = closing
   │   ├── Compare against uploaded snapshot
   │   └── Check trial balance (Σ Debits = Σ Credits)
   └── Cut-Off Validation
       ├── Check for parked/held documents before cut-off
       ├── Validate open GR/IR items
       ├── Verify AR billing docs transferred to accounting
       ├── Check AP invoices completeness
       ├── Review asset capitalisation
       └── Confirm fiscal period locks
        ↓
3. Review Results
   ├── Overall score (0–100)
   ├── GL accounts with variances → mark reconciled or investigate
   ├── Cut-off issues with recommended actions
   └── Export report (JSON / CSV)
        ↓
4. Resolve Issues → Re-run
```

## CSV Snapshot Format

Use `snapshot-template.csv` as a template:

```csv
GLAccount,GLAccountName,Balance,DebitBalance,CreditBalance,Currency
0010100000,Cash,500000.00,650000.00,150000.00,USD
```

## API Endpoints

| Endpoint                           | Method | Description                     |
|------------------------------------|--------|---------------------------------|
| `/api/reconciliation/Runs`         | GET    | List all runs                   |
| `/api/reconciliation/triggerReconciliation` | POST | Start a new run      |
| `/api/reconciliation/validateGLBalances`    | POST | Quick GL validation  |
| `/api/reconciliation/validateCutOffData`    | POST | Quick cut-off check  |
| `/api/reconciliation/getTrialBalance`       | POST | Get trial balance    |
| `/api/reconciliation/uploadSnapshot`        | POST | Upload source CSV    |
| `/api/reconciliation/compareWithSnapshot`   | POST | Compare S4 vs source |
| `/api/reconciliation/getDashboard`          | POST | KPI dashboard data   |
