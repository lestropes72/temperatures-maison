# Températures maison

Web app perso (PWA) pour suivre les températures Netatmo et voir l'effet de la géothermie et de la cheminée.

- Lit la station météo Netatmo via l'API officielle (OAuth, scope `read_station`).
- Ajoute la température extérieure publique (Open-Meteo) comme référence.
- Boutons pour noter quand la géothermie et la cheminée sont allumées.
- Comparaison par état du jour ou avant / après un repère.

Aucun serveur, aucun secret dans ce dépôt : le Client ID / Secret Netatmo et les données restent dans le navigateur du téléphone.
