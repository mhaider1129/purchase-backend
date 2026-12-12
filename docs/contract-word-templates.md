# Contract Word templates

The Contracts page uses the institute's original Word files. Supply them on the backend as private deployment files. The GitHub repository is public, so the supplied drafts belong in private deployment storage.

Set `CONTRACT_WORD_TEMPLATES_DIR` to the absolute path of the mounted template directory. The backend must have read access to these files.

| Path under the configured directory | Source |
|---|---|
| `v1/purchasing.docx` | Master Contract Draft Purchase.docx |
| `v1/leasing.docx` | Master Contract Draft Leasing.docx |
| `v1/sla.docx` | Master SLA Draft.docx |

Keep this version's files unchanged. Saved drafts store edits against the paragraphs of the original version. Changing the order or content of the base document requires a new version.

Open **Contracts → Create new contract**, select **Purchasing** or **Leasing**, and fill the contract form. After saving, open **Word drafts & SLA** and select **Download contract for printing**. The download reads the latest saved contract and fills its title, parties, dates, and structured terms into the original template. From the same tab, create or edit a linked SLA. Open the downloaded Word file to print or save as PDF with the original template layout.

Word templates require the existing contract management permission. Drafts and SLAs use the existing contract document storage and authorization. No database migration is required.
