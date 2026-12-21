---
'livesearch-bridge': minor
---

Team server: who reads admin data is now the owner's alone. A grant with no groups (`groups: null`) now means every group of the workspace except `admin`, so people with an existing all-groups grant do not get the admin tools when an owner turns the `admin` group on; the owner names `admin` in a person's grant to give it (existing grants that named it keep it). Administrators get 403 when they give or change a grant that has the admin group, change the scopes of a workspace that has it (or add or remove a scope that has an admin key pair), or delete such a scope; they can still manage everything else. An admin API key equal to the storefront API key is refused (configuration load, attaching, rotating), and the admin key pair check is limited to one every two seconds per credential.
