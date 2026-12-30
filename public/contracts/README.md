# Carpeta de Contratos Base

Aquí se debe colocar el archivo PDF plantilla del contrato marco:
- **Plantilla vigente:** `contrato_base_v3.pdf` (nombre definido en `CONTRACT_TEMPLATE_FILE`, `src/services/contractService.js`)
- **Versión anterior (respaldo, no borrar):** `contrato_base.pdf`
- El texto en pantalla (`src/data/contractClauses.js`) debe ser idéntico al PDF vigente.

Este archivo es utilizado por el sistema para estampar la firma del comprador, su nombre, cédula y los metadatos de auditoría al momento de adquirir un Piggy.
