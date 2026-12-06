# DNS OVHcloud dans le serveur MCP existant

Le module optionnel s’ajoute à `unraid-mcp`. La passerelle `unraid-mcp-oauth`
conserve son rôle et sa configuration. Aucun conteneur supplémentaire n’est requis.

## Portée et outils

La zone `hugotlab.fr` et les adresses de l’API EU et du serveur OAuth OVHcloud sont
fixées dans le code. Les outils n’acceptent ni zone, ni URL, ni identifiant secret
en argument. Aucun sous-domaine ne bénéficie d’une exception particulière.

| Outil | Action IAM utilisée |
| --- | --- |
| `ovh_dns_list_records` | `dnsZone:apiovh:record/get` |
| `ovh_dns_get_record` | `dnsZone:apiovh:record/get` |
| `ovh_dns_create_record` | `dnsZone:apiovh:record/create` |
| `ovh_dns_edit_record` | `dnsZone:apiovh:record/edit` |
| `ovh_dns_delete_record` | `dnsZone:apiovh:record/delete` |
| `ovh_dns_refresh` | `dnsZone:apiovh:refresh` |

La liste est paginée (50 enregistrements par défaut, 100 au maximum). Les détails
sont lus avec au plus cinq requêtes simultanées. Les mutations ne rafraîchissent
jamais automatiquement la zone et ne sont jamais rejouées automatiquement.
`ovh_dns_refresh` publie **toutes** les modifications en attente, y compris celles
effectuées par un autre outil ou dans la console OVHcloud.

L’authentification utilise OAuth2 `client_credentials`. Le paramètre OAuth
`scope=all` est celui attendu par OVHcloud ; il n’élargit pas la politique IAM
associée au compte. Le jeton d’accès reste en mémoire et est renouvelé avant son
expiration. Le secret reste dans un fichier local, et les erreurs ne renvoient
ni les réponses brutes d’authentification ni les exceptions réseau ou fichiers.

Références : [comptes de service et OAuth2](https://docs.ovhcloud.com/en/guides/account-and-service-management/account-information/authenticate-api-with-service-account),
[API des enregistrements DNS](https://developers.eu.ovhcloud.com/reference/dns/public-zones/records/).

## Préparer les fichiers persistants sans activer le module

Sur Unraid, exécuter la version revue du script fourni dans ce dépôt :

```bash
bash scripts/prepare-ovh-dns.sh /mnt/pool/appdata/unraid-mcp
```

Le script ne télécharge aucune image, ne redémarre aucun conteneur et n’appelle
aucune API DNS. Il sauvegarde les configurations existantes, ajoute seulement les
paramètres absents et prépare le montage DockerMan du fichier secret en lecture
seule. Il préserve les valeurs déjà configurées lors d’une nouvelle exécution.

Dans `/mnt/pool/appdata/unraid-mcp/backend.env`, les nouvelles valeurs sont :

```dotenv
OVH_DNS_ENABLED=false
OVH_DNS_ALLOW_WRITES=false
OVH_CLIENT_ID=
OVH_CLIENT_SECRET_FILE=/run/secrets/ovh_client_secret
```

L’utilisateur remplit lui-même `OVH_CLIENT_ID` dans ce fichier et place uniquement
le Secret client, sans guillemets ni préfixe, dans :

```text
/mnt/pool/appdata/unraid-mcp/ovh_client_secret
```

Le secret n’est pas à ajouter dans `backend.env`, Git, le formulaire Docker ni le
chat. Si un éditeur remplace le fichier, rétablir ses permissions après saisie :

```bash
chown 65532:65532 /mnt/pool/appdata/unraid-mcp/ovh_client_secret
chmod 400 /mnt/pool/appdata/unraid-mcp/ovh_client_secret
```

Les paramètres Unraid existants restent dans `backend.env`. Les sauvegardes,
contenant potentiellement ces paramètres privés, restent sur Unraid en mode 600.
Le dossier parent demeure privé ; le fichier secret est monté directement dans le
conteneur exécuté avec l’UID 65532. Le module refuse un fichier secret vide, un
lien symbolique ou un fichier lisible par le groupe ou les autres utilisateurs.

## Déployer puis vérifier uniquement la lecture

1. Utiliser une image construite depuis le commit contenant le module, avec un
   tag immuable `ghcr.io/maxhugit/unraid-mcp:sha-<commit>`. Une PR teste la
   construction sans publier d’image. Après fusion sur `main`, le workflow publie
   l’image ; un lancement manuel sur une branche publie son tag `sha-*` sans
   déplacer `latest` tant que la branche n’est pas la branche par défaut.
2. Après la saisie des deux valeurs, mettre `OVH_DNS_ENABLED=true` en conservant
   `OVH_DNS_ALLOW_WRITES=false` dans le fichier persistant `backend.env`.
3. Dans DockerMan, vérifier le dépôt d’image et le montage : chemin hôte du secret
   vers `/run/secrets/ovh_client_secret`, mode lecture seule. Le script a préparé
   ce champ dans le modèle existant ; contrôler le formulaire avant application.
4. Recréer uniquement `unraid-mcp` pour charger l’image, le montage et les nouvelles
   variables. Un simple redémarrage ne recharge pas le fichier `--env-file`.
   Conserver le backend lié à `127.0.0.1:8310` et les restrictions existantes.
5. Actualiser la découverte des outils côté client MCP (reconnexion si nécessaire),
   puis appeler uniquement `ovh_dns_list_records` avec `limit=5`. Cet appel ne
   modifie ni ne rafraîchit les DNS. Les écritures restent refusées par le serveur.

Les paramètres OVH sont indépendants des variables d’autorisation de mutation
Unraid. Pour un usage ultérieur des écritures, l’administrateur devra activer
`OVH_DNS_ALLOW_WRITES=true` et recréer le backend. Cela ne lance aucune mutation
en soi ; chaque changement DNS nécessite ensuite un appel de l’outil concerné.

## Retour arrière

Conserver l’identifiant ou le tag immuable de l’image précédente et les sauvegardes
créées par le script. Pour désactiver le module, mettre `OVH_DNS_ENABLED=false`
puis recréer le backend. Un retour à l’image précédente reste possible avec les
paramètres Unraid précédents. Ne jamais afficher les fichiers privés pour
documenter ou vérifier ce retour arrière.

## Vérification de développement

```bash
npm ci --prefix backend --ignore-scripts
npm test --prefix backend
python3 -m unittest discover -s compose-agent/tests -v
bash -n scripts/prepare-ovh-dns.sh
```

Les tests DNS utilisent des réponses HTTP simulées. Aucun identifiant réel ni
appel réseau OVHcloud n’est nécessaire.

L’image et les tests utilisent Zod 4.6.7 avec un verrou de dépendances. Cette
version remplace également la version Zod fournie par l’image amont afin de
corriger GHSA-mrhx-c7xc-m3w5. La construction vérifie que les six outils DNS
peuvent être enregistrés dans l’environnement d’exécution réel.
