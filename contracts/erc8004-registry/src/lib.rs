#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, String, Vec,
};

const MAX_URI_LEN: u32 = 512;
const MAX_BATCH_SIZE: u32 = 50;
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 500_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRecord {
    pub agent_id: u64,
    pub owner: Address,
    pub uri: String,
    pub registered_ledger: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    NextId,
    Agent(u64),
    OwnerCount(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    EmptyUri = 1,
    UriTooLong = 2,
    AgentNotFound = 3,
    NotOwner = 4,
    EmptyBatch = 5,
    BatchTooLarge = 6,
    Overflow = 7,
}

#[contractevent(topics = ["registered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Registered {
    #[topic]
    pub agent_id: u64,
    #[topic]
    pub owner: Address,
    pub uri: String,
    pub ledger: u32,
}

#[contractevent(topics = ["uri_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UriUpdated {
    #[topic]
    pub agent_id: u64,
    #[topic]
    pub owner: Address,
    pub uri: String,
}

#[contractevent(topics = ["transferred"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Transferred {
    #[topic]
    pub agent_id: u64,
    #[topic]
    pub from: Address,
    pub to: Address,
}

#[contract]
pub struct Erc8004Registry;

fn validate_uri(uri: &String) -> Result<(), Error> {
    let len = uri.len();
    if len == 0 {
        return Err(Error::EmptyUri);
    }
    if len > MAX_URI_LEN {
        return Err(Error::UriTooLong);
    }
    Ok(())
}

fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[contractimpl]
impl Erc8004Registry {
    /// Register a single ERC-8004 agent identity on Stellar Soroban.
    pub fn register(env: Env, owner: Address, agent_uri: String) -> Result<u64, Error> {
        owner.require_auth();
        validate_uri(&agent_uri)?;

        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64);
        let updated_next = next_id.checked_add(1).ok_or(Error::Overflow)?;
        let ledger = env.ledger().sequence();

        let rec = AgentRecord {
            agent_id: next_id,
            owner: owner.clone(),
            uri: agent_uri.clone(),
            registered_ledger: ledger,
        };

        let key = DataKey::Agent(next_id);
        env.storage().persistent().set(&key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        let count_key = DataKey::OwnerCount(owner.clone());
        let prev_count: u64 = env.storage().persistent().get(&count_key).unwrap_or(0u64);
        let next_count = prev_count.checked_add(1).ok_or(Error::Overflow)?;
        env.storage().persistent().set(&count_key, &next_count);
        env.storage()
            .persistent()
            .extend_ttl(&count_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        env.storage().instance().set(&DataKey::NextId, &updated_next);
        extend_instance(&env);

        Registered {
            agent_id: next_id,
            owner,
            uri: agent_uri,
            ledger,
        }
        .publish(&env);

        Ok(next_id)
    }

    /// Batch-mint multiple ERC-8004 agent identities in a single Stellar transaction.
    pub fn batch_register(
        env: Env,
        owner: Address,
        agent_uris: Vec<String>,
    ) -> Result<Vec<u64>, Error> {
        owner.require_auth();
        let n = agent_uris.len();
        if n == 0 {
            return Err(Error::EmptyBatch);
        }
        if n > MAX_BATCH_SIZE {
            return Err(Error::BatchTooLarge);
        }

        let mut next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64);
        let ledger = env.ledger().sequence();

        let count_key = DataKey::OwnerCount(owner.clone());
        let mut owner_count: u64 = env.storage().persistent().get(&count_key).unwrap_or(0u64);
        let mut minted = Vec::new(&env);

        for uri in agent_uris.iter() {
            validate_uri(&uri)?;
            let assigned = next_id;
            next_id = next_id.checked_add(1).ok_or(Error::Overflow)?;
            owner_count = owner_count.checked_add(1).ok_or(Error::Overflow)?;

            let rec = AgentRecord {
                agent_id: assigned,
                owner: owner.clone(),
                uri: uri.clone(),
                registered_ledger: ledger,
            };
            let key = DataKey::Agent(assigned);
            env.storage().persistent().set(&key, &rec);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

            Registered {
                agent_id: assigned,
                owner: owner.clone(),
                uri,
                ledger,
            }
            .publish(&env);

            minted.push_back(assigned);
        }

        env.storage().persistent().set(&count_key, &owner_count);
        env.storage()
            .persistent()
            .extend_ttl(&count_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().set(&DataKey::NextId, &next_id);
        extend_instance(&env);

        Ok(minted)
    }

    /// Update the canonical registration URI for an existing agent (owner-only).
    pub fn update_uri(env: Env, agent_id: u64, new_uri: String) -> Result<(), Error> {
        validate_uri(&new_uri)?;
        let key = DataKey::Agent(agent_id);
        let mut rec: AgentRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::AgentNotFound)?;

        rec.owner.require_auth();
        rec.uri = new_uri.clone();
        env.storage().persistent().set(&key, &rec);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        extend_instance(&env);

        UriUpdated {
            agent_id,
            owner: rec.owner,
            uri: new_uri,
        }
        .publish(&env);

        Ok(())
    }

    /// Transfer ownership of an ERC-8004 agent identity to a new Stellar address.
    pub fn transfer_agent(env: Env, agent_id: u64, to: Address) -> Result<(), Error> {
        let key = DataKey::Agent(agent_id);
        let mut rec: AgentRecord = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::AgentNotFound)?;

        let from = rec.owner.clone();
        from.require_auth();

        if from != to {
            let from_key = DataKey::OwnerCount(from.clone());
            let from_count: u64 = env.storage().persistent().get(&from_key).unwrap_or(0u64);
            if from_count > 0 {
                env.storage()
                    .persistent()
                    .set(&from_key, &(from_count - 1));
            }
            let to_key = DataKey::OwnerCount(to.clone());
            let to_count: u64 = env.storage().persistent().get(&to_key).unwrap_or(0u64);
            let next_to = to_count.checked_add(1).ok_or(Error::Overflow)?;
            env.storage().persistent().set(&to_key, &next_to);
            env.storage()
                .persistent()
                .extend_ttl(&to_key, TTL_THRESHOLD, TTL_EXTEND_TO);

            rec.owner = to.clone();
            env.storage().persistent().set(&key, &rec);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }

        extend_instance(&env);

        Transferred {
            agent_id,
            from,
            to,
        }
        .publish(&env);

        Ok(())
    }

    pub fn owner_of(env: Env, agent_id: u64) -> Option<Address> {
        env.storage()
            .persistent()
            .get::<_, AgentRecord>(&DataKey::Agent(agent_id))
            .map(|r| r.owner)
    }

    pub fn token_uri(env: Env, agent_id: u64) -> Option<String> {
        env.storage()
            .persistent()
            .get::<_, AgentRecord>(&DataKey::Agent(agent_id))
            .map(|r| r.uri)
    }

    pub fn get_agent(env: Env, agent_id: u64) -> Option<AgentRecord> {
        env.storage()
            .persistent()
            .get::<_, AgentRecord>(&DataKey::Agent(agent_id))
    }

    pub fn balance_of(env: Env, owner: Address) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::OwnerCount(owner))
            .unwrap_or(0u64)
    }

    pub fn total_supply(env: Env) -> u64 {
        let next_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextId)
            .unwrap_or(1u64);
        next_id.saturating_sub(1)
    }

    pub fn version() -> u32 {
        1
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Env};

    #[test]
    fn test_register_batch_update_and_transfer() {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(Erc8004Registry, ());
        let client = Erc8004RegistryClient::new(&env, &contract_id);

        let owner = Address::generate(&env);
        let new_owner = Address::generate(&env);

        assert_eq!(client.total_supply(), 0);
        assert_eq!(client.version(), 1);

        let id1 = client.register(
            &owner,
            &String::from_str(&env, "https://twin.unykorn.org/.well-known/agent-registration.json"),
        );
        assert_eq!(id1, 1);
        assert_eq!(client.owner_of(&1), Some(owner.clone()));
        assert_eq!(client.balance_of(&owner), 1);

        let mut uris = Vec::new(&env);
        uris.push_back(String::from_str(&env, "https://twin.unykorn.org/agents/intake-01/registration.json"));
        uris.push_back(String::from_str(&env, "https://twin.unykorn.org/agents/settlement-01/registration.json"));
        let ids = client.batch_register(&owner, &uris);
        assert_eq!(ids.len(), 2);
        assert_eq!(ids.get(0), Some(2));
        assert_eq!(ids.get(1), Some(3));
        assert_eq!(client.total_supply(), 3);
        assert_eq!(client.balance_of(&owner), 3);

        client.update_uri(
            &2,
            &String::from_str(&env, "https://twin.unykorn.org/agents/intake-01/v2.json"),
        );
        assert_eq!(
            client.token_uri(&2),
            Some(String::from_str(&env, "https://twin.unykorn.org/agents/intake-01/v2.json"))
        );

        client.transfer_agent(&3, &new_owner);
        assert_eq!(client.owner_of(&3), Some(new_owner.clone()));
        assert_eq!(client.balance_of(&owner), 2);
        assert_eq!(client.balance_of(&new_owner), 1);
    }

    #[test]
    fn test_rejects_empty_uri_and_empty_batch() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(Erc8004Registry, ());
        let client = Erc8004RegistryClient::new(&env, &contract_id);
        let owner = Address::generate(&env);

        assert_eq!(
            client.try_register(&owner, &String::from_str(&env, "")),
            Err(Ok(Error::EmptyUri))
        );
        let empty: Vec<String> = Vec::new(&env);
        assert_eq!(
            client.try_batch_register(&owner, &empty),
            Err(Ok(Error::EmptyBatch))
        );
    }
}
