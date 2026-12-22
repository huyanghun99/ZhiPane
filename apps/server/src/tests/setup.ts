// Ensure tests use an isolated database and do not auto-start the job runner.
process.env.NODE_ENV = 'test';
// Simulation is explicit: tests never rely on NODE_ENV to select the mock.
process.env.AI_MOCK_PROVIDER = '1';
