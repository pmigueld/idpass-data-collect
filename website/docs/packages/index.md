---
id: packages
title: Overview
sidebar_position: 2
---

# ID PASS DataCollect Packages

ID PASS DataCollect is organized into core application packages and external sync adapter packages:

## Package Architecture

```mermaid
graph TB
    A[DataCollect Client] --> B[Backend Server]
    B --> C[Admin Interface]
    B --> D[External Systems]
    
    subgraph "Client Side"
        A
    end
    
    subgraph "Server Side"
        B
        C
    end
    
    subgraph "Integration"
        D
    end
```

## Core Packages

### [DataCollect](/packages/datacollect)
**Client Library for Offline-First Data Management**

- **IndexedDB Storage**: Offline-capable data persistence
- **Event Sourcing**: Complete audit trail and state reconstruction
- **Cross-Platform**: Works in browsers, mobile apps, and desktop applications
- **Encryption Support**: Client-side data encryption capabilities

**Use Cases**: Mobile DataCollection, offline surveys, field data entry

---

### [Backend](/packages/backend)
**Central Sync Server & API**

- **PostgreSQL Storage**: Centralized, reliable data persistence
- **Multi-Client Sync**: Synchronize data across multiple client instances
- **External Integration**: Connect with third-party systems (OpenFn, OpenSPP)
- **Multi-Tenant**: Support for multiple organizations and configurations

**Use Cases**: Central data management, team collaboration, system integration

---

### [Mobile](/packages/mobile)
**Offline-First Mobile Application (`@idpass/data-collect-mobile`)**

- **Offline Data Collection**: Vue 3, Vuetify 4, and Capacitor 8 app backed by IndexedDB via `@idpass/data-collect-core`
- **QR Onboarding**: Load multi-tenant program configurations by scanning a QR code or entering a URL
- **Biometric App Lock**: XState-driven inactivity lock with device biometric authentication
- **Credential Verification**: Claim-169 QR verification and Inji Wallet per-field Verifiable Credential verification

**Use Cases**: Field enumeration, offline household/individual registration, credential verification

---

### Web (`@idpass/data-collect-web`)
**Online Agent & Citizen Self-Service Portal**

- **Agent Portal**: Browser-based online form submission and server-backed entity search
- **Citizen Self-Service**: OTP, National ID, and OIDC login flows with EN/FR localization

**Use Cases**: Browser-based registration, citizen self-service portals

---

### [Admin](/packages/admin)
**Vue.js Administration Interface (`@idpass/data-collect-admin`)**

- **User Management**: Create and manage user accounts and permissions
- **Configuration**: Multi-tenant program wizard, Form.io form builder, and OpenSPP field mapping
- **Data Management**: View collected entities, resolve duplicates and sync conflicts, monitor sync status
- **Customizable**: Theming and branding options

**Use Cases**: Administrative oversight, user onboarding, program configuration

---

### External Sync Adapters (`@idpass/adapter-*`)
**Pluggable External System Integrations**

- **`@idpass/adapter-openspp`**: OpenSPP V1 (Odoo JSON-RPC) and V2 (`spp_api_v2` REST + OAuth2, direct & Change Request modes)
- **`@idpass/adapter-openfn`**: OpenFn workflow integration
- **`@idpass/adapter-mock`**: Reference V2 OAuth2 adapter for the local mock registry server

## Package Relationships

### Data Flow
1. **DataCollect** clients collect data offline using forms and event sourcing
2. **Backend** receives synchronized data from multiple clients
3. **Admin** interface provides management and visualization capabilities
4. **Backend** can sync with external systems for broader integration

### Development Workflow
1. Install and build DataCollect library first (required dependency)
2. Configure and run Backend server for multi-client scenarios
3. Set up Admin interface for user and configuration management


## Next Steps

- [Getting Started Guide](../../getting-started/) - Installation and setup
- [Architecture Overview](../../architecture/) - System design principles
- [Integration Guides](../adapters/openfn-adapter.md) - Cross-package development patterns
